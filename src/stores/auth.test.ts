import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AuthUnlockError,
  InvalidPinError,
  MAX_PIN_ATTEMPTS,
  MIN_KDF_ITERATIONS,
  randomBytes,
  WebAuthnPrfUnavailableError,
} from '@/services/authCrypto'
import { deriveBackupKey } from '@/services/backupCrypto'
import {
  clearLocalVaultKey,
  FINANCE_DATA_KEY,
  getLocalVaultKey,
  isEncryptedLocalRecord,
  isEncryptedSyncConfigRecord,
  SYNC_CONFIG_KEY,
  type SyncConfigData,
} from '@/services/localVault'
import { createDefaultData } from '@/domain/defaults'
import { AUTH_LOCAL_CONFIG_KEY, isSafeAppPath, useAuthStore } from './auth'
import { useBackupStore } from './backup'
import { useFinanceStore } from './finance'
import { useNotificationsStore } from './notifications'
import { useSyncStore } from './sync'
import { useUiStore } from './ui'

const idbStore = new Map<IDBValidKey, unknown>()

vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: IDBValidKey) => idbStore.get(key)),
  set: vi.fn(async (key: IDBValidKey, value: unknown) => {
    idbStore.set(key, value)
  }),
  del: vi.fn(async (key: IDBValidKey) => {
    idbStore.delete(key)
  }),
  setMany: vi.fn(async (entries: [IDBValidKey, unknown][]) => {
    for (const [k, v] of entries) idbStore.set(k, v)
  }),
}))

vi.mock('@/services/sync/api', () => ({
  isSyncServerAvailable: vi.fn(async () => false),
  createSyncApi: vi.fn(() => ({
    pull: vi.fn(async () => ({ changed: false })),
    push: vi.fn(async () => ({ saved: true, version: 1 })),
  })),
}))

const FAST_ITERATIONS = MIN_KDF_ITERATIONS

function createEmitter() {
  const map = new Map<string, Set<EventListener>>()
  return {
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!map.has(type)) map.set(type, new Set())
      map.get(type)!.add(fn)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      map.get(type)?.delete(fn)
    }),
    emit(type: string) {
      for (const fn of [...(map.get(type) ?? [])]) {
        fn({ type } as Event)
      }
    },
    listenerCount(type: string) {
      return map.get(type)?.size ?? 0
    },
  }
}

describe('useAuthStore — blocco locale, sblocco, auto-lock e coda navigazione', () => {
  let docStub: ReturnType<typeof createEmitter> & { visibilityState: string }
  let winStub: ReturnType<typeof createEmitter>

  beforeEach(() => {
    clearLocalVaultKey()
    idbStore.clear()
    docStub = { ...createEmitter(), visibilityState: 'visible' }
    winStub = createEmitter()
    vi.stubGlobal('document', docStub)
    vi.stubGlobal('window', winStub)
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
    setActivePinia(createPinia())
  })

  afterEach(() => {
    try {
      useAuthStore().dispose()
    } catch {
      // Pinia già azzerato
    }
    clearLocalVaultKey()
    vi.useRealTimers()
  })

  it('parte sbloccato senza auth-local-config e carica FinanceData su startUnlockedSession', async () => {
    const auth = useAuthStore()
    const finance = useFinanceStore()

    await auth.init()
    expect(auth.ready).toBe(true)
    expect(auth.localLockEnabled).toBe(false)
    expect(auth.locked).toBe(false)

    await auth.startUnlockedSession('it')
    expect(finance.ready).toBe(true)
    expect(finance.data.categories.length).toBeGreaterThan(0)
  })

  it('avvio bloccato con auth-local-config: nessuna decifratura né FinanceData in RAM finché locked', async () => {
    const setupAuth = useAuthStore()
    const setupFinance = useFinanceStore()
    await setupAuth.init()
    await setupAuth.startUnlockedSession('it')
    setupFinance.addTag('tags', 'DatoPrivato')
    await setupAuth.enableLocalLock({
      passphrase: 'passphrase-sicura-1',
      pin: '123456',
      autoLockMinutes: 5,
      iterations: FAST_ITERATIONS,
    })
    setupAuth.dispose()

    expect(isEncryptedLocalRecord(idbStore.get(FINANCE_DATA_KEY))).toBe(true)
    expect(getLocalVaultKey()).toBeNull()

    // Nuova sessione dell'app (nuova istanza Pinia): all'init deve fermarsi su locked === true.
    setActivePinia(createPinia())
    const auth = useAuthStore()
    const finance = useFinanceStore()

    await auth.init()
    expect(auth.ready).toBe(true)
    expect(auth.localLockEnabled).toBe(true)
    expect(auth.locked).toBe(true)
    expect(auth.hasPin).toBe(true)
    expect(getLocalVaultKey()).toBeNull()
    expect(finance.ready).toBe(false)
    expect(finance.data.categories).toEqual([])
    expect(finance.data.tags).toEqual([])
  })

  it('lock() chiude overlay, mette in pausa sync/notifiche/backup, salva le pendenze e azzera RAM', async () => {
    const auth = useAuthStore()
    const finance = useFinanceStore()
    const sync = useSyncStore()
    const notifications = useNotificationsStore()
    const backup = useBackupStore()
    const ui = useUiStore()

    await auth.init()
    await auth.startUnlockedSession('it')
    const baseData = createDefaultData('it')
    const derived = await deriveBackupKey('sync-pass', undefined, FAST_ITERATIONS)
    const syncCfg: SyncConfigData = {
      serverKey: 'chiave-server-molto-segreta-32-caratteri',
      key: derived,
      state: { version: 2, base: baseData, lastSyncedAt: '2026-12-01T08:00:00Z' },
    }
    idbStore.set(SYNC_CONFIG_KEY, syncCfg)
    await sync.init()

    expect(sync.enabled).toBe(true)
    expect(sync.serverKey).toBe(syncCfg.serverKey)

    await auth.enableLocalLock({
      passphrase: 'passphrase-sicura-1',
      autoLockMinutes: 5,
      iterations: FAST_ITERATIONS,
    })

    expect(isEncryptedLocalRecord(idbStore.get(FINANCE_DATA_KEY))).toBe(true)
    expect(isEncryptedSyncConfigRecord(idbStore.get(SYNC_CONFIG_KEY))).toBe(true)

    const pauseSpy = vi.spyOn(sync, 'pauseForLock')
    const notifCleanupSpy = vi.spyOn(notifications, 'cleanup')
    const backupCleanupSpy = vi.spyOn(backup, 'cleanup')

    finance.addTag('tags', 'ModificaPrimaDelBlocco')
    await new Promise((r) => setTimeout(r, 0))
    ui.openQuickAdd()
    ui.openSearch()
    const confirmPromise = ui.confirm({ title: 'Conferma', message: 'Sicuro?', confirmLabel: 'Ok' })

    await auth.lock()

    expect(await confirmPromise).toBe(false)
    expect(ui.quickAddOpen).toBe(false)
    expect(ui.searchOpen).toBe(false)
    expect(ui.confirmRequest).toBeNull()
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(notifCleanupSpy).toHaveBeenCalledTimes(1)
    expect(backupCleanupSpy).toHaveBeenCalledTimes(1)
    expect(auth.locked).toBe(true)
    expect(getLocalVaultKey()).toBeNull()
    expect(sync.enabled).toBe(false)
    expect(sync.serverKey).toBe('')
    expect(finance.ready).toBe(false)
    expect(finance.data.categories).toEqual([])
    expect(finance.data.tags).toEqual([])

    // Rifiuta passphrase errata e sblocca correttamente con quella giusta ricaricando i dati salvati prima del blocco.
    await expect(auth.unlockWithPassphrase('sbagliata')).rejects.toBeInstanceOf(AuthUnlockError)
    expect(auth.locked).toBe(true)
    expect(getLocalVaultKey()).toBeNull()

    await auth.unlockWithPassphrase('passphrase-sicura-1')
    expect(auth.locked).toBe(false)
    expect(getLocalVaultKey()).not.toBeNull()
    expect(finance.ready).toBe(true)
    expect(finance.data.tags.map((t) => t.name)).toContain('ModificaPrimaDelBlocco')
    expect(sync.enabled).toBe(true)
    expect(sync.serverKey).toBe(syncCfg.serverKey)
  })

  it('conta i tentativi PIN errati tra riavvii e distrugge il wrapper PIN al 5° errore', async () => {
    const auth = useAuthStore()
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.enableLocalLock({
      passphrase: 'passphrase-master-sicura',
      pin: '135790',
      autoLockMinutes: null,
      iterations: FAST_ITERATIONS,
    })
    await auth.lock()

    // Un PIN malformato non consuma tentativi.
    await expect(auth.unlockWithPin('123')).rejects.toBeInstanceOf(InvalidPinError)
    expect(auth.pinFailedAttempts).toBe(0)
    expect(auth.pinAttemptsRemaining).toBe(MAX_PIN_ATTEMPTS)

    for (let attempt = 1; attempt <= 3; attempt++) {
      await expect(auth.unlockWithPin('000000')).rejects.toBeInstanceOf(AuthUnlockError)
      expect(auth.pinFailedAttempts).toBe(attempt)
      expect(auth.pinAttemptsRemaining).toBe(MAX_PIN_ATTEMPTS - attempt)
      expect(auth.hasPin).toBe(true)
    }

    // Il contatore è persistito in IndexedDB e sopravvive al riavvio dello store.
    auth.dispose()
    setActivePinia(createPinia())
    const restarted = useAuthStore()
    await restarted.init()
    expect(restarted.pinFailedAttempts).toBe(3)
    expect(restarted.pinAttemptsRemaining).toBe(2)

    await expect(restarted.unlockWithPin('000000')).rejects.toBeInstanceOf(AuthUnlockError)
    expect(restarted.pinFailedAttempts).toBe(4)
    expect(restarted.hasPin).toBe(true)

    // 5° errore consecutivo -> distruzione wrapper PIN in memoria e su IndexedDB.
    await expect(restarted.unlockWithPin('000000')).rejects.toBeInstanceOf(AuthUnlockError)
    expect(restarted.hasPin).toBe(false)
    expect(restarted.pinDestroyed).toBe(true)
    const savedConfig = idbStore.get(AUTH_LOCAL_CONFIG_KEY) as { pinWrapper: unknown; pinFailedAttempts: number }
    expect(savedConfig.pinWrapper).toBeNull()
    expect(savedConfig.pinFailedAttempts).toBe(MAX_PIN_ATTEMPTS)

    await expect(restarted.unlockWithPin('135790')).rejects.toBeInstanceOf(AuthUnlockError)

    // Lo sblocco con la passphrase funziona sempre e azzera pinDestroyed.
    await restarted.unlockWithPassphrase('passphrase-master-sicura')
    expect(restarted.locked).toBe(false)
    expect(restarted.pinDestroyed).toBe(false)

    // Reimpostazione di un nuovo PIN e verifica azzeramento contatore dopo sblocco riuscito.
    await restarted.setPin('passphrase-master-sicura', '246810', { iterations: FAST_ITERATIONS })
    expect(restarted.hasPin).toBe(true)
    await restarted.lock()
    await expect(restarted.unlockWithPin('999999')).rejects.toBeInstanceOf(AuthUnlockError)
    expect(restarted.pinFailedAttempts).toBe(1)
    await restarted.unlockWithPin('246810')
    expect(restarted.locked).toBe(false)
    expect(restarted.pinFailedAttempts).toBe(0)
  })

  it('supporta WebAuthn PRF mockato per registrazione e sblocco e rifiuta gli host IP', async () => {
    const auth = useAuthStore()
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.enableLocalLock({
      passphrase: 'passphrase-sicura-1',
      autoLockMinutes: null,
      iterations: FAST_ITERATIONS,
    })

    // Su host IP Proxmox degrada prima ancora di derivare o invocare WebAuthn.
    await expect(
      auth.enableBiometric('passphrase-sicura-1', {
        env: { hostname: '192.168.1.50', isSecureContext: true, hasWebAuthn: true, hasCrypto: true },
      }),
    ).rejects.toBeInstanceOf(WebAuthnPrfUnavailableError)
    expect(auth.hasBiometric).toBe(false)

    const env = { hostname: 'pocketly.vercel.app', isSecureContext: true, hasWebAuthn: true, hasCrypto: true }
    const prfSecret = randomBytes(32)
    const rawId = new Uint8Array([1, 2, 3, 4, 5, 6]).buffer
    const credentials = {
      create: vi.fn(async () => ({
        id: 'cred-1',
        type: 'public-key',
        rawId,
        getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: prfSecret } } }),
      })) as unknown as CredentialsContainer['create'],
      get: vi.fn(async () => ({
        id: 'cred-1',
        type: 'public-key',
        rawId,
        getClientExtensionResults: () => ({ prf: { results: { first: prfSecret } } }),
      })) as unknown as CredentialsContainer['get'],
    }

    await auth.enableBiometric('passphrase-sicura-1', { credentials, env })
    expect(auth.hasBiometric).toBe(true)

    await auth.lock()
    expect(auth.locked).toBe(true)

    await auth.unlockWithBiometric({ credentials, env })
    expect(auth.locked).toBe(false)
    expect(getLocalVaultKey()).not.toBeNull()
  })

  it('gestisce i timeout auto-lock (Immediato, timer con inattività/ripresa e Solo manuale)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'))

    const auth = useAuthStore()
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.enableLocalLock({
      passphrase: 'passphrase-sicura-1',
      autoLockMinutes: 0,
      iterations: FAST_ITERATIONS,
    })

    // 1. Immediato (`0`): al passaggio in background blocca subito.
    docStub.visibilityState = 'hidden'
    docStub.emit('visibilitychange')
    await vi.waitFor(() => expect(auth.locked).toBe(true))

    docStub.visibilityState = 'visible'
    await auth.unlockWithPassphrase('passphrase-sicura-1')

    // 2. Timer 1 minuto: l'attività resetta il timer; trascorso il minuto blocca.
    await auth.setAutoLockMinutes(1)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(auth.locked).toBe(false)

    winStub.emit('pointerdown')
    await vi.advanceTimersByTimeAsync(45_000)
    expect(auth.locked).toBe(false)

    await vi.advanceTimersByTimeAsync(16_000)
    await vi.waitFor(() => expect(auth.locked).toBe(true))

    // 3. Sospensione in background oltre la soglia di 1 minuto: blocca appena l'app torna visibile.
    await auth.unlockWithPassphrase('passphrase-sicura-1')
    docStub.visibilityState = 'hidden'
    docStub.emit('visibilitychange')
    vi.setSystemTime(new Date(Date.now() + 90_000))
    docStub.visibilityState = 'visible'
    docStub.emit('visibilitychange')
    await vi.waitFor(() => expect(auth.locked).toBe(true))

    // 4. Solo manuale (`null`): non blocca né per inattività né in background.
    await auth.unlockWithPassphrase('passphrase-sicura-1')
    await auth.setAutoLockMinutes(null)
    docStub.visibilityState = 'hidden'
    docStub.emit('visibilitychange')
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(auth.locked).toBe(false)
  })

  it('accoda POCKETLY_NAVIGATE finché bloccato o in avvio ed esegue solo percorsi interni sicuri dopo lo sblocco', async () => {
    const auth = useAuthStore()
    const navigate = vi.fn()

    expect(isSafeAppPath('/ricorrenti')).toBe(true)
    expect(isSafeAppPath('https://evil.example')).toBe(false)
    expect(isSafeAppPath('//evil.example')).toBe(false)

    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.enableLocalLock({
      passphrase: 'passphrase-sicura-1',
      autoLockMinutes: null,
      iterations: FAST_ITERATIONS,
    })
    await auth.lock()

    // Mentre è bloccato non naviga e scarta eventuali URL esterni.
    auth.handlePushNavigate('https://evil.example', navigate)
    auth.handlePushNavigate('/ricorrenti?highlight=rec-1', navigate)
    expect(navigate).not.toHaveBeenCalled()
    expect(auth.pendingNavigateUrl).toBe('/ricorrenti?highlight=rec-1')
    expect(auth.flushPendingNavigation(navigate)).toBe(false)

    // Dopo lo sblocco svuota la coda una sola volta.
    await auth.unlockWithPassphrase('passphrase-sicura-1')
    expect(auth.flushPendingNavigation(navigate)).toBe(true)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/ricorrenti?highlight=rec-1')
    expect(auth.pendingNavigateUrl).toBeNull()
    expect(auth.flushPendingNavigation(navigate)).toBe(false)

    // Quando già sbloccato naviga subito.
    auth.handlePushNavigate('/prestiti', navigate)
    expect(navigate).toHaveBeenCalledWith('/prestiti')
  })

  it('cambia passphrase e disattiva il blocco locale ripristinando IndexedDB in chiaro', async () => {
    const auth = useAuthStore()
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.enableLocalLock({
      passphrase: 'passphrase-iniziale',
      autoLockMinutes: 5,
      iterations: FAST_ITERATIONS,
    })

    await auth.changePassphrase('passphrase-iniziale', 'nuova-passphrase-2', { iterations: FAST_ITERATIONS })
    await auth.lock()
    await expect(auth.unlockWithPassphrase('passphrase-iniziale')).rejects.toBeInstanceOf(AuthUnlockError)
    await auth.unlockWithPassphrase('nuova-passphrase-2')
    expect(auth.locked).toBe(false)

    await auth.disableLocalLock('nuova-passphrase-2')
    expect(auth.localLockEnabled).toBe(false)
    expect(auth.locked).toBe(false)
    expect(getLocalVaultKey()).toBeNull()
    expect(idbStore.has(AUTH_LOCAL_CONFIG_KEY)).toBe(false)
    expect(isEncryptedLocalRecord(idbStore.get(FINANCE_DATA_KEY))).toBe(false)
  })
})
