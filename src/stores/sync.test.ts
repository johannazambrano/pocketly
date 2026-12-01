import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultData } from '@/domain/defaults'
import { generateLocalDataKey } from '@/services/authCrypto'
import { deriveBackupKey } from '@/services/backupCrypto'
import {
  clearLocalVaultKey,
  encryptSyncConfig,
  isEncryptedSyncConfigRecord,
  setLocalVaultKey,
  SYNC_CONFIG_KEY,
  type SyncConfigData,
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
const pushSpy = vi.fn(async () => ({ saved: true as const, version: 2 }))
const isServerAvailSpy = vi.fn(async () => true)

vi.mock('@/services/sync/api', () => ({
  isSyncServerAvailable: () => isServerAvailSpy(),
  createSyncApi: () => ({
    pull: pullSpy,
    push: pushSpy,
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

  async function seedSyncConfig(encryptWithLocalKey: CryptoKey | null): Promise<SyncConfigData> {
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
    const cfg: SyncConfigData = {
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
})
