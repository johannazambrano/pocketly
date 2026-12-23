import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultData } from '@/domain/defaults'
import { generateLocalDataKey, generateVaultDek } from '@/services/authCrypto'
import { deriveBackupKey, isEncryptedBackupV2, type EncryptedSyncPayload } from '@/services/backupCrypto'
import { HttpAuthError, HttpGoneError } from '@/services/http'
import {
  clearLocalVaultKey,
  encryptSyncConfig,
  isAccountSyncConfig,
  isEncryptedSyncConfigRecord,
  setLocalVaultKey,
  SYNC_CONFIG_KEY,
  syncConfigKey,
  type LegacySyncConfigData,
} from '@/services/localVault'
import { useFinanceStore } from './finance'
import { useSyncStore } from './sync'

const idbStore = new Map<string, unknown>()
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => idbStore.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    idbStore.set(key, value)
  }),
  del: vi.fn(async (key: string) => {
    idbStore.delete(key)
  }),
}))

const pullSpy = vi.fn(async () => ({ changed: false as const }))
const pushSpy = vi.fn(async (_baseVersion?: number, _payload?: EncryptedSyncPayload) => ({
  saved: true as const,
  version: 2,
}))
const vaultPullSpy = vi.fn(async () => ({ changed: true as const, version: 0, payload: null }))
const vaultPushSpy = vi.fn(async (_baseVersion?: number, _payload?: EncryptedSyncPayload) => ({
  saved: true as const,
  version: 1,
}))
const isServerAvailSpy = vi.fn(async () => true)
const serverAuthModeSpy = vi.fn((): 'legacy' | 'accounts' => 'legacy')

vi.mock('@/services/sync/api', () => ({
  isSyncServerAvailable: () => isServerAvailSpy(),
  getSyncServerInfo: async () => ({
    available: await isServerAvailSpy(),
    api: 2,
    authMode: serverAuthModeSpy(),
  }),
  createSyncApi: () => ({
    pull: pullSpy,
    push: pushSpy,
  }),
  createVaultSyncApi: () => ({
    pull: vaultPullSpy,
    push: vaultPushSpy,
  }),
}))

function createEventTargetStub() {
  const listeners = new Map<string, Set<EventListener>>()
  return {
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn)
    }),
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0
    },
  }
}

describe('useSyncStore — cifratura sync-config at-rest e pauseForLock', () => {
  let docStub: ReturnType<typeof createEventTargetStub> & { visibilityState: string }
  let winStub: ReturnType<typeof createEventTargetStub>

  beforeEach(() => {
    clearLocalVaultKey()
    idbStore.clear()
    pullSpy.mockClear()
    pushSpy.mockClear()
    isServerAvailSpy.mockResolvedValue(true)

    docStub = { ...createEventTargetStub(), visibilityState: 'visible' }
    winStub = createEventTargetStub()
    vi.stubGlobal('document', docStub)
    vi.stubGlobal('window', winStub)
    vi.stubGlobal('navigator', { onLine: true })
    setActivePinia(createPinia())
  })

  afterEach(() => {
    const sync = useSyncStore()
    sync.pauseForLock()
    clearLocalVaultKey()
    vi.useRealTimers()
  })

  async function seedSyncConfig(encryptWithLocalKey: CryptoKey | null): Promise<LegacySyncConfigData> {
    const finance = useFinanceStore()
    await finance.init('it')
    const base = createDefaultData('it')
    base.oneTimeExpenses.push({
      id: 'b1',
      name: 'Spese sync riservate',
      amount: 8800,
      date: '2026-11-30',
      categoryId: base.categories[0]!.id,
      paymentMethodId: base.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    const derived = await deriveBackupKey('sync-secret', undefined, 100_000)
    const cfg: LegacySyncConfigData = {
      serverKey: 'chiave-server-molto-segreta-32-caratteri',
      key: derived,
      state: { version: 1, base, lastSyncedAt: '2026-11-30T09:00:00Z' },
    }
    if (encryptWithLocalKey) {
      idbStore.set(SYNC_CONFIG_KEY, await encryptSyncConfig(cfg, encryptWithLocalKey))
    } else {
      idbStore.set(SYNC_CONFIG_KEY, cfg)
    }
    return cfg
  }

  it('salva e carica sync-config cifrata in IndexedDB con chiave attiva', async () => {
    const localKey = await generateLocalDataKey(false)
    setLocalVaultKey(localKey)
    const cfg = await seedSyncConfig(localKey)

    const sync = useSyncStore()
    await sync.init()

    expect(sync.enabled).toBe(true)
    expect(sync.serverKey).toBe(cfg.serverKey)
    expect(sync.status).toBe('synced')

    const storedAfterSync = idbStore.get(SYNC_CONFIG_KEY)
    expect(isEncryptedSyncConfigRecord(storedAfterSync)).toBe(true)
    const serialized = JSON.stringify(storedAfterSync)
    expect(serialized).not.toContain(cfg.serverKey)
    expect(serialized).not.toContain('Spese sync riservate')
  })

  it('non espone config né cancella IndexedDB se sync-config è cifrata e manca la chiave locale', async () => {
    const localKey = await generateLocalDataKey(false)
    setLocalVaultKey(localKey)
    await seedSyncConfig(localKey)
    const encryptedBefore = idbStore.get(SYNC_CONFIG_KEY)

    clearLocalVaultKey()
    const sync = useSyncStore()
    await sync.init()

    expect(sync.enabled).toBe(false)
    expect(sync.serverKey).toBe('')
    expect(idbStore.get(SYNC_CONFIG_KEY)).toBe(encryptedBefore)
    expect(pullSpy).not.toHaveBeenCalled()
  })

  it('pauseForLock azzera serverKey/config in RAM, ferma listener/watcher e riprende dopo unlock', async () => {
    vi.useFakeTimers()
    const localKey = await generateLocalDataKey(false)
    setLocalVaultKey(localKey)
    const cfg = await seedSyncConfig(localKey)

    const baseDocVis = docStub.listenerCount('visibilitychange')
    const finance = useFinanceStore()
    const sync = useSyncStore()
    await sync.init()

    expect(sync.enabled).toBe(true)
    expect(docStub.listenerCount('visibilitychange')).toBe(baseDocVis + 1)
    expect(winStub.listenerCount('online')).toBe(1)
    expect(winStub.listenerCount('focus')).toBe(1)

    sync.pauseForLock()
    clearLocalVaultKey()

    expect(sync.enabled).toBe(false)
    expect(sync.serverKey).toBe('')
    expect(sync.status).toBe('idle')
    expect(sync.problem).toBeNull()
    expect(docStub.listenerCount('visibilitychange')).toBe(baseDocVis)
    expect(winStub.listenerCount('online')).toBe(0)
    expect(winStub.listenerCount('focus')).toBe(0)
    // Il record cifrato su IndexedDB resta intatto
    expect(isEncryptedSyncConfigRecord(idbStore.get(SYNC_CONFIG_KEY))).toBe(true)

    // Mutazioni mentre è in pausa non devono far partire alcuna sync
    pullSpy.mockClear()
    pushSpy.mockClear()
    finance.addTag('tags', 'Durante blocco')
    await vi.advanceTimersByTimeAsync(25_000)
    expect(pullSpy).not.toHaveBeenCalled()
    expect(pushSpy).not.toHaveBeenCalled()

    // Sblocco: reimposto chiave e chiamo init() -> decifra e riattiva i trigger
    setLocalVaultKey(localKey)
    await sync.init()
    expect(sync.enabled).toBe(true)
    expect(sync.serverKey).toBe(cfg.serverKey)
    expect(docStub.listenerCount('visibilitychange')).toBe(baseDocVis + 1)
    expect(winStub.listenerCount('online')).toBe(1)
    expect(winStub.listenerCount('focus')).toBe(1)
  })

  it('supporta connectAccountVault (v2), offline-first, 410 legacyRetired e 401 sessionExpired', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    const sync = useSyncStore()
    serverAuthModeSpy.mockReturnValue('accounts')
    await sync.init()
    expect(sync.authMode).toBe('accounts')

    const vaultDek = await generateVaultDek(false)
    vaultPullSpy.mockResolvedValueOnce({ changed: true, version: 0, payload: null })
    vaultPushSpy.mockResolvedValueOnce({ saved: true, version: 1 })
    const outcome = await sync.connectAccountVault('vault-acc-1', vaultDek, 1)
    expect(outcome).toBe('done')
    expect(sync.isAccountMode).toBe(true)
    expect(sync.activeVaultId).toBe('vault-acc-1')
    expect(isEncryptedBackupV2(vaultPushSpy.mock.calls[0]?.[1])).toBe(true)

    const savedCfg = idbStore.get(syncConfigKey('vault-acc-1')) as Parameters<typeof isAccountSyncConfig>[0]
    expect(isAccountSyncConfig(savedCfg)).toBe(true)
    expect(idbStore.has(SYNC_CONFIG_KEY)).toBe(false)

    // Modalità offline: non chiama il server e imposta stato offline
    vi.stubGlobal('navigator', { onLine: false })
    vaultPullSpy.mockClear()
    await sync.syncNow()
    expect(vaultPullSpy).not.toHaveBeenCalled()
    expect(sync.status).toBe('offline')

    // Online con sessione revocata (401) -> sessionExpired
    vi.stubGlobal('navigator', { onLine: true })
    vaultPullSpy.mockRejectedValueOnce(new HttpAuthError())
    await sync.syncNow()
    expect(sync.status).toBe('error')
    expect(sync.problem).toBe('sessionExpired')

    // Legacy 410 Gone -> legacyRetired
    await sync.disconnect()
    await seedSyncConfig(null)
    await sync.init()
    pullSpy.mockRejectedValueOnce(new HttpGoneError())
    await sync.syncNow()
    expect(sync.status).toBe('error')
    expect(sync.problem).toBe('legacyRetired')
  })

  it('disconnect attende il ciclo di sync in volo prima di rimuovere sync-config da IndexedDB', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    const sync = useSyncStore()
    serverAuthModeSpy.mockReturnValue('accounts')

    const vaultDek = await generateVaultDek(false)
    idbStore.set(syncConfigKey('vault-race-1'), {
      mode: 'account',
      vaultId: 'vault-race-1',
      keyVersion: 1,
      vaultDek,
      state: { version: 1, base: createDefaultData('it'), lastSyncedAt: '2026-12-01T00:00:00.000Z' },
    })

    vaultPullSpy.mockClear()
    vaultPushSpy.mockClear()
    let resolvePull!: (value: { changed: true; version: number; payload: null }) => void
    const pullPromise = new Promise<{ changed: true; version: number; payload: null }>((resolve) => {
      resolvePull = resolve
    })
    vaultPullSpy.mockImplementationOnce(() => pullPromise)

    // init() carica la config e lancia subito syncNow(), che resta sospesa sulla pull.
    const initDone = sync.init('vault-race-1')
    await vi.waitFor(() => expect(vaultPullSpy).toHaveBeenCalledTimes(1))

    // disconnect() deve aspettare che la sync in volo termini e lasciare la chiave eliminata.
    const disconnectDone = sync.disconnect()
    resolvePull({ changed: true, version: 1, payload: null })
    await Promise.all([disconnectDone, initDone])

    expect(sync.enabled).toBe(false)
    expect(idbStore.has(syncConfigKey('vault-race-1'))).toBe(false)
    expect(vaultPushSpy).not.toHaveBeenCalled()
  })


  it('la configurazione scritta dalla versione in produzione (senza `mode`) resta collegata', async () => {
    const cfg = await seedSyncConfig(null)
    expect('mode' in (idbStore.get(SYNC_CONFIG_KEY) as object)).toBe(false)

    const sync = useSyncStore()
    await sync.init()

    expect(sync.enabled).toBe(true)
    expect(sync.isAccountMode).toBe(false)
    expect(sync.serverKey).toBe(cfg.serverKey)
    expect(sync.status).toBe('synced')
  })
})
