import { del, get, set } from 'idb-keyval'
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, watch, type WatchStopHandle } from 'vue'
import type { AuthMode } from '@/services/auth/api'
import { CryptoUnavailableError, isCryptoAvailable, WrongPasswordError, type DerivedKey } from '@/services/backupCrypto'
import { HttpAuthError, HttpBlockedError, HttpForbiddenError, HttpGoneError, HttpUnreachableError } from '@/services/http'
import {
  decryptSyncConfig,
  encryptSyncConfig,
  getLocalVaultKey,
  isAccountSyncConfig,
  isEncryptedSyncConfigRecord,
  SYNC_CONFIG_KEY,
  type SyncConfigData,
} from '@/services/localVault'
import { createSyncApi, createVaultSyncApi, getSyncServerInfo } from '@/services/sync/api'
import {
  prepareConnection,
  prepareVaultConnection,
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
  | 'unknown'

function problemOf(e: unknown, accountMode = false): SyncProblem {
  if (e instanceof HttpGoneError) return 'legacyRetired'
  if (e instanceof HttpForbiddenError) return 'sessionExpired'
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
  const status = ref<SyncStatus>('idle')
  const problem = ref<SyncProblem | null>(null)
  /** Collegamento in attesa della scelta tra i dati del server e quelli del dispositivo. */
  const pendingChoice = shallowRef<PendingSyncChoice | null>(null)

  const enabled = computed(() => !!config.value)
  const isAccountMode = computed(() => isAccountSyncConfig(config.value))
  const activeVaultId = computed(() => (isAccountSyncConfig(config.value) ? config.value.vaultId : null))
  const lastSyncedAt = computed(() => config.value?.state.lastSyncedAt ?? null)

  async function saveConfig(next: SyncConfig | null) {
    config.value = next
    try {
      if (next) {
        const normalized: SyncConfig = { ...next, state: clonePlain(next.state) }
        const localKey = getLocalVaultKey()
        await set(SYNC_CONFIG_KEY, localKey ? await encryptSyncConfig(normalized, localKey) : normalized)
      } else {
        await del(SYNC_CONFIG_KEY)
      }
    } catch (e) {
      console.error('Salvataggio della configurazione di sincronizzazione non riuscito', e)
    }
  }

  // --- sincronizzazione ------------------------------------------------------

  let running: Promise<void> | null = null
  let again = false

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
    const cfg = config.value
    if (!cfg) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      status.value = 'offline'
      return
    }
    status.value = 'syncing'
    const accountCfg = isAccountSyncConfig(cfg)
    try {
      const state = accountCfg
        ? await syncOnce({
            api: createVaultSyncApi(cfg.vaultId, useAuthStore().authenticatedCall),
            cipher: {
              kind: 'vault',
              vaultId: cfg.vaultId,
              vaultDek: cfg.vaultDek,
              keyVersion: cfg.keyVersion,
              compress: true,
            },
            state: cfg.state,
            getLocal: () => finance.data,
            setLocal: (data) => {
              if (config.value === cfg) void finance.applySynced(data)
            },
          })
        : await syncOnce({
            api: createSyncApi(cfg.serverKey),
            key: cfg.key,
            state: cfg.state,
            getLocal: () => finance.data,
            setLocal: (data) => {
              if (config.value === cfg) void finance.applySynced(data)
            },
          })
      // Nel frattempo la sincronizzazione potrebbe essere stata disattivata o messa in pausa dal blocco.
      if (config.value !== cfg) return
      await saveConfig({ ...cfg, state })
      status.value = 'synced'
      problem.value = null
    } catch (e) {
      if (config.value !== cfg) return
      const p = problemOf(e, accountCfg)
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
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('focus', onFocus)
    }
    listening = false
  }

  /** Sospende i trigger e rimuove `serverKey` e `SyncState.base` dalla RAM al blocco dell'app senza toccare IndexedDB. */
  function pauseForLock() {
    stopTriggers()
    again = false
    config.value = null
    pendingChoice.value = null
    status.value = 'idle'
    problem.value = null
  }

  async function init() {
    try {
      const raw = await get<unknown>(SYNC_CONFIG_KEY)
      if (isEncryptedSyncConfigRecord(raw)) {
        const localKey = getLocalVaultKey()
        if (!localKey) {
          config.value = null
        } else {
          try {
            config.value = await decryptSyncConfig(raw, localKey)
          } catch (e) {
            console.error('Decifratura della configurazione di sincronizzazione non riuscita', e)
            config.value = null
          }
        }
      } else {
        config.value = (raw as SyncConfig | undefined) ?? null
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

  // --- collegamento e scollegamento ------------------------------------------

  async function finishConnect(serverKey: string, key: DerivedKey, state: SyncState) {
    await saveConfig({ mode: 'legacy', serverKey, key, state })
    status.value = 'synced'
    problem.value = null
    startTriggers()
  }

  async function finishAccountConnect(vaultId: string, vaultDek: CryptoKey, keyVersion: number, state: SyncState) {
    await saveConfig({ mode: 'account', vaultId, keyVersion, vaultDek, state })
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
    stopTriggers()
    again = false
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
    syncNow,
    connect,
    connectAccountVault,
    choose,
    cancelChoice,
    disconnect,
    problemOf: (e: unknown) => problemOf(e, isAccountMode.value),
  }
})
