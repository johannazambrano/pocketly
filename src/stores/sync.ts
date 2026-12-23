import { del, get, set } from 'idb-keyval'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch, type WatchStopHandle } from 'vue'
import type { AuthMode } from '@/services/auth/api'
import { CryptoUnavailableError, isCryptoAvailable, WrongPasswordError, type DerivedKey } from '@/services/backupCrypto'
import { HttpApiError, HttpAuthError, HttpBlockedError, HttpForbiddenError, HttpGoneError, HttpUnreachableError } from '@/services/http'
import {
  decryptSyncConfig,
  encryptSyncConfig,
  getLocalVaultKey,
  isAccountSyncConfig,
  isEncryptedSyncConfigRecord,
  SYNC_CONFIG_KEY,
  syncConfigKey,
  type SyncConfigData,
} from '@/services/localVault'
import { toNonExtractableLocalDataKey } from '@/services/authCrypto'
import { createSyncApi, createVaultSyncApi, getSyncServerInfo } from '@/services/sync/api'
import {
  prepareConnection,
  prepareVaultConnection,
  SyncAbortedError,
  SyncBusyError,
  SyncConflictError,
  syncOnce,
  useDeviceData,
  useServerData,
  useVaultDeviceData,
  type ConnectResult,
  type SyncState,
  type VaultConnectResult,
} from '@/services/sync/engine'
import { useAuthStore } from '@/stores/auth'
import { useFinanceStore } from '@/stores/finance'
import { NewerFormatError } from '@/services/migration'
import type { FinanceData } from '@/types/models'
import { clonePlain } from '@/utils/clone'

/** Attesa dopo una modifica prima di inviarla, per raggruppare più modifiche di fila. */
const CHANGE_DELAY_MS = 1500
/**
 * Controllo delle novità mentre l'app è visibile. Senza novità il server risponde 304 senza dati,
 * quindi costa pochissimo anche su telefono.
 */
const PERIODIC_MS = 20 * 1000

/**
 * Configurazione salvata sul dispositivo, fuori dai dati finanziari (non finisce nei backup).
 * La chiave di cifratura è un CryptoKey non estraibile: la password non viene salvata.
 */
type SyncConfig = SyncConfigData

export type SyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'error'
/** Cosa è andato storto, per mostrare il messaggio giusto. */
export type SyncProblem =
  | 'serverKey'
  | 'password'
  | 'sessionExpired'
  | 'legacyRetired'
  | 'blocked'
  | 'offline'
  | 'crypto'
  | 'conflict'
  | 'outdated'
  | 'keyRotated'
  | 'unknown'

function problemOf(e: unknown, accountMode = false): SyncProblem {
  if (e instanceof HttpGoneError) return 'legacyRetired'
  if (e instanceof HttpForbiddenError) return 'sessionExpired'
  if (e instanceof HttpApiError && e.code === 'key_version_mismatch') return 'keyRotated'
  if (e instanceof HttpAuthError) return accountMode ? 'sessionExpired' : 'serverKey'
  if (e instanceof WrongPasswordError) return 'password'
  if (e instanceof HttpBlockedError) return 'blocked'
  if (e instanceof HttpUnreachableError || e instanceof SyncBusyError) return 'offline'
  if (e instanceof CryptoUnavailableError) return 'crypto'
  if (e instanceof SyncConflictError) return 'conflict'
  // I dati sul server vengono da una versione più nuova: questa app non li tocca finché non viene aggiornata.
  if (e instanceof NewerFormatError) return 'outdated'
  return 'unknown'
}

type PendingSyncChoice =
  | { mode: 'legacy'; serverKey: string; result: ConnectResult & { remote: FinanceData } }
  | {
      mode: 'account'
      vaultId: string
      keyVersion: number
      vaultDek: CryptoKey
      result: VaultConnectResult & { remote: FinanceData }
    }

export const useSyncStore = defineStore('sync', () => {
  const finance = useFinanceStore()

  /** Il server di sincronizzazione risponde? `null` finché non si sa (su Vercel non c'è). */
  const available = ref<boolean | null>(null)
  const authMode = ref<AuthMode | null>(null)
  const cryptoAvailable = isCryptoAvailable()
  const config = shallowRef<SyncConfig | null>(null)
  const scopedVaultId = ref<string | null>(null)
  const status = ref<SyncStatus>('idle')
  const problem = ref<SyncProblem | null>(null)
  /** Collegamento in attesa della scelta tra i dati del server e quelli del dispositivo. */
  const pendingChoice = shallowRef<PendingSyncChoice | null>(null)

  const enabled = computed(() => !!config.value)
  const isAccountMode = computed(() => isAccountSyncConfig(config.value))
  const activeVaultId = computed(() => (isAccountSyncConfig(config.value) ? config.value.vaultId : null))
  const lastSyncedAt = computed(() => config.value?.state.lastSyncedAt ?? null)

  async function saveConfig(next: SyncConfig | null, vaultId: string | null = scopedVaultId.value) {
    config.value = next
    const targetKey = syncConfigKey(vaultId)
    try {
      if (next) {
        const normalized: SyncConfig = { ...next, state: clonePlain(next.state) }
        const localKey = getLocalVaultKey()
        if (localKey) {
          await set(targetKey, await encryptSyncConfig(normalized, localKey, vaultId))
        } else if (isAccountSyncConfig(normalized) && normalized.vaultDek.extractable) {
          // Senza blocco su disco va una copia da cui la chiave non si può esportare.
          await set(targetKey, { ...normalized, vaultDek: await toNonExtractableLocalDataKey(normalized.vaultDek) })
        } else {
          await set(targetKey, normalized)
        }
      } else {
        await del(targetKey)
      }
    } catch (e) {
      console.error('Salvataggio della configurazione di sincronizzazione non riuscito', e)
    }
  }

  // --- sincronizzazione ------------------------------------------------------

  let running: Promise<void> | null = null
  let again = false
  let scopeEpoch = 0

  /** Attende la chiusura dell'eventuale ciclo di sync già in volo (dopo `pauseForLock`). */
  async function waitForIdle(): Promise<void> {
    if (running) {
      await running.catch(() => {})
    }
  }

  /** Avvia una sincronizzazione; se ce n'è già una in corso, ne fa un'altra subito dopo. */
  function syncNow(): Promise<void> {
    if (!config.value) return Promise.resolve()
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      do {
        again = false
        await runOnce()
      } while (again && config.value)
    })().finally(() => (running = null))
    return running
  }

  async function runOnce() {
    let cfg = config.value
    if (!cfg) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      status.value = 'offline'
      return
    }
    const runEpoch = scopeEpoch
    status.value = 'syncing'
    const isAccount = isAccountSyncConfig(cfg)
    try {
      if (isAccountSyncConfig(cfg)) {
        const auth = useAuthStore()
        let activeCfg = cfg
        const latestVault = auth.accountVaults.find((v) => v.id === activeCfg.vaultId)
        const latestDek = auth.getVaultDek(activeCfg.vaultId)
        if (latestVault && latestDek && latestVault.keyVersion > activeCfg.keyVersion) {
          activeCfg = { ...activeCfg, keyVersion: latestVault.keyVersion, vaultDek: latestDek }
          cfg = activeCfg
          await saveConfig(activeCfg, activeCfg.vaultId)
        }

        const startFinanceVaultId = finance.activeVaultId
        const staleCheck = () =>
          runEpoch !== scopeEpoch || config.value !== activeCfg || finance.activeVaultId !== startFinanceVaultId

        const executeAccountSync = (targetCfg: typeof activeCfg) =>
          syncOnce({
            api: createVaultSyncApi(targetCfg.vaultId, auth.authenticatedCall),
            cipher: {
              kind: 'vault',
              vaultId: targetCfg.vaultId,
              vaultDek: targetCfg.vaultDek,
              keyVersion: targetCfg.keyVersion,
              compress: true,
            },
            state: targetCfg.state,
            getLocal: () => finance.data,
            setLocal: (data) => {
              if (!staleCheck()) void finance.applySynced(data)
            },
            shouldAbort: staleCheck,
          })

        let state: SyncState
        try {
          state = await executeAccountSync(activeCfg)
        } catch (err) {
          if (err instanceof HttpApiError && err.status === 409 && err.code === 'key_version_mismatch') {
            await auth.refreshVaults()
            if (staleCheck()) return
            const rotatedVault = auth.accountVaults.find((v) => v.id === activeCfg.vaultId)
            const rotatedDek = auth.getVaultDek(activeCfg.vaultId)
            if (rotatedVault && rotatedDek && rotatedVault.keyVersion > activeCfg.keyVersion) {
              activeCfg = { ...activeCfg, keyVersion: rotatedVault.keyVersion, vaultDek: rotatedDek }
              cfg = activeCfg
              await saveConfig(activeCfg, activeCfg.vaultId)
              state = await executeAccountSync(activeCfg)
            } else {
              throw err
            }
          } else {
            throw err
          }
        }
        if (runEpoch !== scopeEpoch || config.value !== activeCfg) return
        await saveConfig({ ...activeCfg, state }, activeCfg.vaultId)
      } else {
        const legacyCfg = cfg
        const startFinanceVaultId = finance.activeVaultId
        const legacyStale = () =>
          runEpoch !== scopeEpoch || config.value !== legacyCfg || finance.activeVaultId !== startFinanceVaultId
        const state = await syncOnce({
          api: createSyncApi(legacyCfg.serverKey),
          key: legacyCfg.key,
          state: legacyCfg.state,
          getLocal: () => finance.data,
          setLocal: (data) => {
            if (!legacyStale()) void finance.applySynced(data)
          },
          shouldAbort: legacyStale,
        })
        if (runEpoch !== scopeEpoch || config.value !== legacyCfg) return
        await saveConfig({ ...legacyCfg, state }, null)
      }
      if (runEpoch !== scopeEpoch) return
      status.value = 'synced'
      problem.value = null
    } catch (e) {
      if (e instanceof SyncAbortedError) {
        if (config.value === cfg && status.value === 'syncing') status.value = 'idle'
        return
      }
      if (runEpoch !== scopeEpoch || config.value !== cfg) return
      const p = problemOf(e, isAccount)
      if (p === 'unknown') console.error('Sincronizzazione non riuscita', e)
      problem.value = p
      status.value = p === 'offline' ? 'offline' : 'error'
    }
  }

  let changeTimer: ReturnType<typeof setTimeout> | undefined
  let periodicTimer: ReturnType<typeof setInterval> | undefined
  let stopDataWatch: WatchStopHandle | null = null
  let listening = false

  function onVisibilityChange() {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') void syncNow()
  }

  function onOnline() {
    void syncNow()
  }

  function onFocus() {
    void syncNow()
  }

  function startTriggers() {
    if (listening) return
    listening = true
    stopDataWatch = watch(
      () => finance.data,
      () => {
        if (!config.value) return
        clearTimeout(changeTimer)
        changeTimer = setTimeout(() => void syncNow(), CHANGE_DELAY_MS)
      },
      { deep: true },
    )
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
      periodicTimer = setInterval(() => {
        if (document.visibilityState === 'visible') void syncNow()
      }, PERIODIC_MS)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', onOnline)
      // Due finestre affiancate restano sempre "visibili": passare dall'una all'altra si vede solo dal focus.
      window.addEventListener('focus', onFocus)
    }
  }

  function stopTriggers() {
    clearTimeout(changeTimer)
    changeTimer = undefined
    stopDataWatch?.()
    stopDataWatch = null
    clearInterval(periodicTimer)
    periodicTimer = undefined
    if (listening) {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onOnline)
        window.removeEventListener('focus', onFocus)
      }
    }
    listening = false
  }

  /** Sospende i trigger e rimuove `serverKey` e `SyncState.base` dalla RAM al blocco dell'app senza toccare IndexedDB. */
  function pauseForLock() {
    scopeEpoch++
    stopTriggers()
    again = false
    scopedVaultId.value = null
    config.value = null
    pendingChoice.value = null
    status.value = 'idle'
    problem.value = null
  }

  async function decodeStoredSyncConfig(raw: unknown, vaultId: string | null): Promise<SyncConfig | null> {
    if (isEncryptedSyncConfigRecord(raw)) {
      const localKey = getLocalVaultKey()
      if (!localKey) return null
      try {
        return await decryptSyncConfig(raw, localKey, vaultId)
      } catch (e) {
        console.error('Decifratura della configurazione di sincronizzazione non riuscita', e)
        return null
      }
    }
    return (raw as SyncConfig | undefined) ?? null
  }

  async function init(vaultId: string | null = null) {
    scopeEpoch++
    stopTriggers()
    again = false
    const cleanId = vaultId?.trim() || null
    scopedVaultId.value = cleanId
    try {
      const raw = await get<unknown>(syncConfigKey(cleanId))
      if (raw !== undefined && raw !== null) {
        config.value = await decodeStoredSyncConfig(raw, cleanId)
      } else if (cleanId) {
        const legacyRaw = await get<unknown>(SYNC_CONFIG_KEY)
        const legacyCfg = legacyRaw !== undefined && legacyRaw !== null ? await decodeStoredSyncConfig(legacyRaw, null) : null
        if (legacyCfg && isAccountSyncConfig(legacyCfg) && legacyCfg.vaultId === cleanId) {
          await saveConfig(legacyCfg, cleanId)
        } else {
          config.value = null
        }
      } else {
        config.value = null
      }
    } catch {
      config.value = null
    }
    const info = await getSyncServerInfo()
    available.value = info.available
    authMode.value = info.available ? info.authMode : null
    if (config.value && available.value) {
      startTriggers()
      await syncNow()
    }
  }

  /** Aggiorna localmente keyVersion/vaultDEK in seguito a una rotazione chiave lato proprietario. */
  async function updateAccountVaultKey(vaultId: string, vaultDek: CryptoKey, keyVersion: number): Promise<void> {
    if (!config.value || !isAccountSyncConfig(config.value) || config.value.vaultId !== vaultId) return
    await saveConfig({ ...config.value, vaultDek, keyVersion })
  }

  // --- collegamento e scollegamento ------------------------------------------

  async function finishConnect(serverKey: string, key: DerivedKey, state: SyncState) {
    await saveConfig({ mode: 'legacy', serverKey, key, state })
    status.value = 'synced'
    problem.value = null
    startTriggers()
  }

  async function finishAccountConnect(vaultId: string, vaultDek: CryptoKey, keyVersion: number, state: SyncState) {
    scopedVaultId.value = vaultId
    await saveConfig({ mode: 'account', vaultId, keyVersion, vaultDek, state }, vaultId)
    status.value = 'synced'
    problem.value = null
    startTriggers()
  }

  /**
   * Collega questo dispositivo (modalità legacy con `serverKey` + password).
   * Restituisce `choose` se ci sono dati da tutte e due le parti.
   */
  async function connect(serverKey: string, password: string): Promise<'done' | 'choose'> {
    problem.value = null
    if (!cryptoAvailable) throw new CryptoUnavailableError()
    const api = createSyncApi(serverKey)
    const result = await prepareConnection(api, password, finance.data)
    if (result.kind === 'choose') {
      pendingChoice.value = { mode: 'legacy', serverKey, result }
      return 'choose'
    }
    if (result.kind === 'server') {
      await finance.applySynced(result.remote)
      await finishConnect(serverKey, result.key, useServerData(result))
    } else {
      await finishConnect(serverKey, result.key, await useDeviceData(api, result, finance.data))
    }
    return 'done'
  }

  /**
   * Collega questo dispositivo al vault cifrato dell'account autenticato (`vaultId` + `vaultDEK`).
   */
  async function connectAccountVault(
    vaultId: string,
    vaultDek: CryptoKey,
    keyVersion = 1,
  ): Promise<'done' | 'choose'> {
    problem.value = null
    if (!cryptoAvailable) throw new CryptoUnavailableError()
    const api = createVaultSyncApi(vaultId, useAuthStore().authenticatedCall)
    const cipher = { kind: 'vault' as const, vaultId, vaultDek, keyVersion, compress: true }
    const result = await prepareVaultConnection(api, cipher, finance.data)
    if (result.kind === 'choose') {
      pendingChoice.value = { mode: 'account', vaultId, keyVersion, vaultDek, result }
      return 'choose'
    }
    if (result.kind === 'server') {
      await finance.applySynced(result.remote)
      await finishAccountConnect(vaultId, vaultDek, keyVersion, useServerData(result))
    } else {
      await finishAccountConnect(
        vaultId,
        vaultDek,
        keyVersion,
        await useVaultDeviceData(api, cipher, result.version, finance.data),
      )
    }
    return 'done'
  }

  /** Scelta dopo un collegamento con dati da tutte e due le parti: la fonte scelta sovrascrive l'altra. */
  async function choose(source: 'server' | 'device') {
    const pending = pendingChoice.value
    if (!pending) return
    if (pending.mode === 'account') {
      const { vaultId, keyVersion, vaultDek, result } = pending
      if (source === 'server') {
        await finance.applySynced(result.remote)
        await finishAccountConnect(vaultId, vaultDek, keyVersion, useServerData(result))
      } else {
        const api = createVaultSyncApi(vaultId, useAuthStore().authenticatedCall)
        const cipher = { kind: 'vault' as const, vaultId, vaultDek, keyVersion, compress: true }
        await finishAccountConnect(
          vaultId,
          vaultDek,
          keyVersion,
          await useVaultDeviceData(api, cipher, result.version, finance.data),
        )
      }
      pendingChoice.value = null
      return
    }
    const { serverKey, result } = pending
    if (source === 'server') {
      await finance.applySynced(result.remote)
      await finishConnect(serverKey, result.key, useServerData(result))
    } else {
      await finishConnect(serverKey, result.key, await useDeviceData(createSyncApi(serverKey), result, finance.data))
    }
    pendingChoice.value = null
  }

  function cancelChoice() {
    pendingChoice.value = null
  }

  /** Scollega questo dispositivo: i dati restano qui e sul server, smette solo di sincronizzare. */
  async function disconnect() {
    scopeEpoch++
    stopTriggers()
    again = false
    config.value = null
    await waitForIdle()
    await saveConfig(null)
    status.value = 'idle'
    problem.value = null
  }

  return {
    available,
    authMode,
    cryptoAvailable,
    enabled,
    isAccountMode,
    activeVaultId,
    status,
    problem,
    lastSyncedAt,
    pendingChoice,
    serverKey: computed(() => (config.value && !isAccountSyncConfig(config.value) ? config.value.serverKey : '')),
    init,
    pauseForLock,
    waitForIdle,
    syncNow,
    connect,
    connectAccountVault,
    choose,
    cancelChoice,
    disconnect,
    updateAccountVaultKey,
    problemOf: (e: unknown) => problemOf(e, isAccountMode.value),
  }
})
