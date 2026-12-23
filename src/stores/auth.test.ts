import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AuthUnlockError,
  computeSafetyFingerprint,
  generateVaultDek,
  InvalidPinError,
  MAX_PIN_ATTEMPTS,
  MIN_KDF_ITERATIONS,
  randomBytes,
  WeakMasterPasswordError,
  WebAuthnPrfUnavailableError,
} from '@/services/authCrypto'
import { encryptWithVaultDek, decryptWithVaultDek, type EncryptedBackupV2 } from '@/services/backupCrypto'
import { deriveBackupKey } from '@/services/backupCrypto'
import {
  ACTIVE_VAULT_ID_KEY,
  clearLocalVaultKey,
  FINANCE_DATA_KEY,
  financeDataKey,
  getLocalVaultKey,
  isEncryptedLocalRecord,
  isEncryptedSyncConfigRecord,
  SYNC_CONFIG_KEY,
  syncConfigKey,
  type SyncConfigData,
} from '@/services/localVault'
import { createDefaultData } from '@/domain/defaults'
import { HttpAuthError, HttpUnreachableError } from '@/services/http'
import { createVaultSyncApi, getSyncServerInfo } from '@/services/sync/api'
import { AUTH_LOCAL_CONFIG_KEY, AUTH_VAULTS_META_KEY, isSafeAppPath, MasterKeyLockedError, MemberKeyChangedError, UnverifiedMemberKeysError, useAuthStore, VAULT_KEY_PINS_KEY } from './auth'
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
  getSyncServerInfo: vi.fn(async () => ({ available: false, api: 0, authMode: 'legacy' })),
  createSyncApi: vi.fn(() => ({
    pull: vi.fn(async () => ({ changed: false })),
    push: vi.fn(async () => ({ saved: true, version: 1 })),
  })),
  createVaultSyncApi: vi.fn(() => ({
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

describe('useAuthStore — account Zero-Knowledge, Envelope Encryption e sessioni', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    setActivePinia(createPinia())
    idbStore.clear()
    vi.stubGlobal('document', { ...createEmitter(), visibilityState: 'visible' })
    vi.stubGlobal('window', createEmitter())
  })

  afterEach(() => {
    useAuthStore().dispose()
    useFinanceStore().dispose()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function createFakeBackend() {
    let savedUser: {
      id: string
      username: string
      role: 'admin' | 'member'
      kdfSalt: string
      kdfIterations: number
      authKey: string
      publicKey: string
      encryptedPrivateKey: string
      encryptedRecoveryBlob: string
    } | null = null
    let savedVaults: Array<{
      id: string
      kind: 'personal' | 'shared'
      name: string
      keyVersion: number
      role: 'owner' | 'editor'
      wrappedDek: string
    }> = []
    let refreshCount = 0
    let refreshUnauthorized = false
    let syncVersion = 4
    const syncCiphertext = 'unchanged-history-ciphertext'

    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (url === '/api/health') {
        return json({ service: 'pocketly-sync', api: 2, authMode: 'accounts' })
      }
      if (url === '/api/auth/register') {
        savedUser = {
          id: 'user-1',
          username: body.username,
          role: 'admin',
          kdfSalt: body.kdfSalt,
          kdfIterations: body.kdfIterations,
          authKey: body.authKey,
          publicKey: body.publicKey,
          encryptedPrivateKey: body.encryptedPrivateKey,
          encryptedRecoveryBlob: body.encryptedRecoveryBlob,
        }
        savedVaults = [
          {
            id: 'vault-personal-1',
            kind: 'personal',
            name: body.vaultName || 'Personale',
            keyVersion: 1,
            role: 'owner',
            wrappedDek: body.wrappedDek,
          },
        ]
        return json(
          {
            accessToken: 'tok-initial',
            expiresIn: 900,
            sessionId: 'sess-1',
            user: {
              id: savedUser.id,
              username: savedUser.username,
              role: savedUser.role,
              kdfSalt: savedUser.kdfSalt,
              kdfIterations: savedUser.kdfIterations,
              publicKey: savedUser.publicKey,
              encryptedPrivateKey: savedUser.encryptedPrivateKey,
            },
            vaults: savedVaults,
          },
          201,
        )
      }
      if (url === '/api/auth/params') {
        if (!savedUser) return json({ error: 'unexpected' }, 404)
        return json({ kdf: 'PBKDF2-SHA256', iterations: savedUser.kdfIterations, salt: savedUser.kdfSalt })
      }
      if (url === '/api/auth/login') {
        if (!savedUser || body.authKey !== savedUser.authKey) return json({ error: 'invalid credentials' }, 401)
        return json({
          accessToken: 'tok-login',
          expiresIn: 900,
          sessionId: 'sess-2',
          user: {
            id: savedUser.id,
            username: savedUser.username,
            role: savedUser.role,
            kdfSalt: savedUser.kdfSalt,
            kdfIterations: savedUser.kdfIterations,
            publicKey: savedUser.publicKey,
            encryptedPrivateKey: savedUser.encryptedPrivateKey,
          },
          vaults: savedVaults,
        })
      }
      if (url === '/api/auth/refresh') {
        refreshCount++
        if (refreshUnauthorized || !savedUser) return json({ error: 'revoked' }, 401)
        return json({
          accessToken: `tok-refresh-${refreshCount}`,
          expiresIn: 900,
          sessionId: 'sess-2',
          user: {
            id: savedUser.id,
            username: savedUser.username,
            role: savedUser.role,
            kdfSalt: savedUser.kdfSalt,
            kdfIterations: savedUser.kdfIterations,
            publicKey: savedUser.publicKey,
            encryptedPrivateKey: savedUser.encryptedPrivateKey,
          },
          vaults: savedVaults,
        })
      }
      if (url === '/api/vaults' && init?.method === 'POST') {
        const created = {
          id: body.id,
          kind: 'shared' as const,
          name: body.name,
          keyVersion: 1,
          role: 'owner' as const,
          wrappedDek: body.wrappedDek,
        }
        savedVaults = [...savedVaults, created]
        return json({ vault: created }, 201)
      }
      if (url === '/api/vaults') {
        return json({ vaults: savedVaults })
      }
      if (url === '/api/auth/change-password') {
        if (!savedUser || body.currentAuthKey !== savedUser.authKey) return json({ error: 'wrong password' }, 401)
        savedUser.authKey = body.newAuthKey
        savedUser.kdfSalt = body.newKdfSalt
        savedUser.kdfIterations = body.newKdfIterations
        savedUser.encryptedPrivateKey = body.encryptedPrivateKey
        savedVaults = savedVaults.map((v) => ({ ...v, wrappedDek: body.vaultDeks[v.id] ?? v.wrappedDek }))
        return json({ ok: true })
      }
      if (url === '/api/auth/recover/blob') {
        if (!savedUser) return json({ error: 'not found' }, 404)
        return json({
          encryptedRecoveryBlob: savedUser.encryptedRecoveryBlob,
          vaults: savedVaults.map(({ id, kind, name, keyVersion, wrappedDek }) => ({
            id,
            kind,
            name,
            keyVersion,
            wrappedDek,
          })),
        })
      }
      if (url === '/api/auth/recover') {
        if (!savedUser) return json({ error: 'not found' }, 404)
        // Come il server: servono le DEK di tutti gli archivi dell'utente.
        if (Object.keys(body.vaultDeks).sort().join() !== savedVaults.map((v) => v.id).sort().join()) {
          return json({ error: 'invalid_request', message: 'vaultDeks must match user vault memberships' }, 400)
        }
        savedUser.authKey = body.newAuthKey
        savedUser.kdfSalt = body.newKdfSalt
        savedUser.kdfIterations = body.newKdfIterations
        savedUser.encryptedPrivateKey = body.encryptedPrivateKey
        savedVaults = savedVaults.map((v) => ({ ...v, wrappedDek: body.vaultDeks[v.id] ?? v.wrappedDek }))
        return json({
          accessToken: 'tok-recovered',
          expiresIn: 900,
          sessionId: 'sess-3',
          user: {
            id: savedUser.id,
            username: savedUser.username,
            role: savedUser.role,
            kdfSalt: savedUser.kdfSalt,
            kdfIterations: savedUser.kdfIterations,
            publicKey: savedUser.publicKey,
            encryptedPrivateKey: savedUser.encryptedPrivateKey,
          },
          vaults: savedVaults,
        })
      }
      if (url === '/api/auth/logout') return json({ ok: true })
      throw new Error(`unexpected ${url}`)
    })

    return {
      fetchMock,
      getSavedUser: () => savedUser,
      getRefreshCount: () => refreshCount,
      setRefreshUnauthorized: (v: boolean) => {
        refreshUnauthorized = v
      },
      getSyncSnapshot: () => ({ syncVersion, syncCiphertext }),
    }
  }

  it('registrazione, login, cambio Master Password senza ricifratura storico e recovery key round-trip', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()

    // Password debole rifiutata prima di qualsiasi chiamata di rete
    await expect(
      auth.registerAccount({
        inviteCode: 'inv-1',
        username: 'jonny',
        masterPassword: 'password123',
        iterations: FAST_ITERATIONS,
      }),
    ).rejects.toBeInstanceOf(WeakMasterPasswordError)

    const reg = await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'Jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    expect(reg.recoveryKey.startsWith('PKLY-')).toBe(true)
    expect(auth.isAuthenticated).toBe(true)
    expect(auth.hasAccessToken).toBe(true)
    // Estraibile per poterla salvare dentro il blocco locale: su disco non va mai così com'è
    expect(auth.getVaultDek('vault-personal-1')?.extractable).toBe(true)
    // Nessun accessToken o Recovery Key salvati su IndexedDB
    for (const val of idbStore.values()) {
      expect(JSON.stringify(val)).not.toContain('tok-initial')
      expect(JSON.stringify(val)).not.toContain(reg.recoveryKey)
    }

    const oldSalt = backend.getSavedUser()!.kdfSalt
    const syncBefore = backend.getSyncSnapshot()

    // Cambio Master Password: nuovo sale, nuovi wrapper, storico sync intatto
    await auth.changeAccountPassword({
      currentPassword: 'Casa-Fiori-92!',
      newPassword: 'Nuova-Chiave-99!',
      iterations: FAST_ITERATIONS,
    })
    expect(backend.getSavedUser()!.kdfSalt).not.toBe(oldSalt)
    expect(backend.getSyncSnapshot()).toEqual(syncBefore)

    await auth.logoutAccount()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.hasAccessToken).toBe(false)
    expect(auth.getVaultDek('vault-personal-1')).toBeNull()

    // Login con la nuova password
    await auth.loginAccount({ username: 'jonny', masterPassword: 'Nuova-Chiave-99!' })
    expect(auth.isAuthenticated).toBe(true)
    expect(auth.getVaultDek('vault-personal-1')).not.toBeNull()

    // Recupero account con Recovery Key e nuova password
    await auth.logoutAccount()
    await auth.recoverAccount({
      username: 'jonny',
      resetToken: 'reset-tok-1',
      recoveryKey: reg.recoveryKey,
      newPassword: 'Terza-Chiave-77!',
      iterations: FAST_ITERATIONS,
    })
    expect(auth.isAuthenticated).toBe(true)
    expect(auth.getVaultDek('vault-personal-1')).not.toBeNull()
  })

  it('refreshSession è single-flight, silenzioso offline e azzera accessToken su lock()', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()
    await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })

    // Refresh concorrenti -> una sola chiamata HTTP
    const [t1, t2] = await Promise.all([auth.refreshSession(), auth.refreshSession()])
    expect(t1).toBe('tok-refresh-1')
    expect(t2).toBe('tok-refresh-1')
    expect(backend.getRefreshCount()).toBe(1)

    // Offline -> nessuna chiamata fetch, sessionExpired resta false
    vi.stubGlobal('navigator', { onLine: false })
    expect(await auth.refreshSession()).toBeNull()
    expect(backend.getRefreshCount()).toBe(1)
    expect(auth.accountSessionExpired).toBe(false)

    // Online con 401 -> accountSessionExpired = true
    vi.stubGlobal('navigator', { onLine: true })
    backend.setRefreshUnauthorized(true)
    expect(await auth.refreshSession()).toBeNull()
    expect(auth.accountSessionExpired).toBe(true)
    expect(auth.hasAccessToken).toBe(false)

    // lock() locale azzera segreti account in RAM
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.enableLocalLock({
      passphrase: 'passphrase-sicura-1',
      autoLockMinutes: null,
      iterations: FAST_ITERATIONS,
    })
    backend.setRefreshUnauthorized(false)
    await auth.refreshSession()
    expect(auth.hasAccessToken).toBe(true)
    await auth.lock()
    expect(auth.hasAccessToken).toBe(false)
    expect(auth.getVaultDek('vault-personal-1')).toBeNull()
  })

  it('condivide vault via ECDH P-256 con Safety Fingerprint e ruota keyVersion + 1 alla rimozione membro', async () => {
    interface MemUser {
      id: string
      username: string
      role: 'admin' | 'member'
      kdfSalt: string
      kdfIterations: number
      authKey: string
      publicKey: string
      encryptedPrivateKey: string
    }
    interface MemVault {
      id: string
      kind: 'personal' | 'shared'
      name: string
      keyVersion: number
    }
    interface MemMember {
      userId: string
      role: 'owner' | 'editor'
      wrappedDek: string
      keyVersion: number
      addedAt: string
    }
    interface MemInvite {
      id: string
      vaultId: string
      invitedUserId: string
      invitedBy: string
      ephemeralPub: string
      wrappedDek: string
      keyVersion: number
      status: 'pending' | 'accepted' | 'declined' | 'revoked'
      createdAt: string
    }

    const users = new Map<string, MemUser>()
    const usersByName = new Map<string, MemUser>()
    const vaults = new Map<string, MemVault>()
    const members = new Map<string, Map<string, MemMember>>()
    const invites = new Map<string, MemInvite>()
    const tokens = new Map<string, string>()
    let seq = 0
    let conflictsLeft = 0
    let sentSnapshot: { baseVersion: number; payload: EncryptedBackupV2 } | null = null

    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })

    const listUserVaults = (userId: string) => {
      const out = []
      for (const [vid, map] of members.entries()) {
        const m = map.get(userId)
        const v = vaults.get(vid)
        if (m && v) {
          out.push({
            id: v.id,
            kind: v.kind,
            name: v.name,
            keyVersion: v.keyVersion,
            role: m.role,
            wrappedDek: m.wrappedDek,
          })
        }
      }
      return out
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const headers = new Headers(init?.headers)
        const bearer = headers.get('Authorization')?.replace(/^Bearer\s+/, '') ?? ''
        const actorId = tokens.get(bearer)
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}

        if (url === '/api/health') return json({ service: 'pocketly-sync', api: 2, authMode: 'accounts' })
        if (url === '/api/auth/register') {
          const id = `u-${++seq}`
          const role = users.size === 0 ? 'admin' : 'member'
          const user: MemUser = {
            id,
            username: body.username,
            role,
            kdfSalt: body.kdfSalt,
            kdfIterations: body.kdfIterations,
            authKey: body.authKey,
            publicKey: body.publicKey,
            encryptedPrivateKey: body.encryptedPrivateKey,
          }
          users.set(id, user)
          usersByName.set(user.username, user)
          const vid = `v-personal-${id}`
          vaults.set(vid, { id: vid, kind: 'personal', name: 'Personale', keyVersion: 1 })
          members.set(
            vid,
            new Map([[id, { userId: id, role: 'owner', wrappedDek: body.wrappedDek, keyVersion: 1, addedAt: '2026-12-02' }]]),
          )
          const tok = `tok-${id}-${++seq}`
          tokens.set(tok, id)
          return json(
            {
              accessToken: tok,
              expiresIn: 900,
              sessionId: `s-${id}`,
              user: { ...user },
              vaults: listUserVaults(id),
            },
            201,
          )
        }
        if (url === '/api/auth/params') {
          const u = usersByName.get(String(body.username).trim().toLowerCase())
          if (!u) return json({ error: 'not found' }, 404)
          return json({ kdf: 'PBKDF2-SHA256', iterations: u.kdfIterations, salt: u.kdfSalt })
        }
        if (url === '/api/auth/login') {
          const u = usersByName.get(String(body.username).trim().toLowerCase())
          if (!u || u.authKey !== body.authKey) return json({ error: 'invalid' }, 401)
          const tok = `tok-${u.id}-${++seq}`
          tokens.set(tok, u.id)
          return json({
            accessToken: tok,
            expiresIn: 900,
            sessionId: `s-${u.id}`,
            user: { ...u },
            vaults: listUserVaults(u.id),
          })
        }
        if (url === '/api/auth/logout') return json({ ok: true })
        if (!actorId) return json({ error: 'unauthorized' }, 401)

        if (url === '/api/vaults' && method === 'POST') {
          const vid = String(body.id)
          vaults.set(vid, { id: vid, kind: 'shared', name: body.name, keyVersion: 1 })
          members.set(
            vid,
            new Map([[actorId, { userId: actorId, role: 'owner', wrappedDek: body.wrappedDek, keyVersion: 1, addedAt: '2026-12-02' }]]),
          )
          return json(
            { vault: { id: vid, kind: 'shared', name: body.name, keyVersion: 1, role: 'owner', wrappedDek: body.wrappedDek } },
            201,
          )
        }
        const pubMatch = url.match(/^\/api\/users\/([^/]+)\/public-key$/)
        if (pubMatch) {
          const u = usersByName.get(decodeURIComponent(pubMatch[1]!))
          if (!u) return json({ error: 'not found' }, 404)
          return json({ userId: u.id, username: u.username, publicKey: u.publicKey })
        }
        const invMatch = url.match(/^\/api\/vaults\/([^/]+)\/invites$/)
        if (invMatch && method === 'POST') {
          const vid = invMatch[1]!
          const target = usersByName.get(body.username)!
          const id = `vinv-${++seq}`
          const inv: MemInvite = {
            id,
            vaultId: vid,
            invitedUserId: target.id,
            invitedBy: actorId,
            ephemeralPub: body.ephemeralPub,
            wrappedDek: body.wrappedDek,
            keyVersion: body.keyVersion,
            status: 'pending',
            createdAt: '2026-12-02T10:00:00Z',
          }
          invites.set(id, inv)
          return json(
            {
              invite: {
                id,
                vaultId: vid,
                invitedUserId: target.id,
                invitedUsername: target.username,
                keyVersion: body.keyVersion,
                status: 'pending',
                createdAt: inv.createdAt,
              },
            },
            201,
          )
        }
        if (url === '/api/vault-invites' && method === 'GET') {
          const list = [...invites.values()]
            .filter((i) => i.invitedUserId === actorId && i.status === 'pending')
            .map((i) => ({
              id: i.id,
              vaultId: i.vaultId,
              vaultName: vaults.get(i.vaultId)!.name,
              vaultKind: 'shared',
              invitedByUserId: i.invitedBy,
              invitedByUsername: users.get(i.invitedBy)!.username,
              ephemeralPub: i.ephemeralPub,
              wrappedDek: i.wrappedDek,
              keyVersion: i.keyVersion,
              status: 'pending',
              createdAt: i.createdAt,
            }))
          return json({ invites: list })
        }
        const accMatch = url.match(/^\/api\/vaults\/([^/]+)\/invites\/([^/]+)\/accept$/)
        if (accMatch && method === 'POST') {
          const [, vid, iid] = accMatch
          const inv = invites.get(iid!)!
          inv.status = 'accepted'
          const v = vaults.get(vid!)!
          members.get(vid!)!.set(actorId, {
            userId: actorId,
            role: 'editor',
            wrappedDek: body.wrappedDek,
            keyVersion: v.keyVersion,
            addedAt: '2026-12-02',
          })
          return json({
            vault: { id: vid, kind: v.kind, name: v.name, keyVersion: v.keyVersion, role: 'editor', wrappedDek: body.wrappedDek },
          })
        }
        const memMatch = url.match(/^\/api\/vaults\/([^/]+)\/members$/)
        if (memMatch && method === 'GET') {
          const vid = memMatch[1]!
          const v = vaults.get(vid)!
          const mlist = [...members.get(vid)!.values()].map((m) => ({
            userId: m.userId,
            username: users.get(m.userId)!.username,
            publicKey: users.get(m.userId)!.publicKey,
            role: m.role,
            keyVersion: m.keyVersion,
            addedAt: m.addedAt,
          }))
          return json({ vault: v, members: mlist, pendingInvites: [] })
        }
        const delMatch = url.match(/^\/api\/vaults\/([^/]+)\/members\/([^/]+)$/)
        if (delMatch && method === 'DELETE') {
          const [, vid, targetId] = delMatch
          const v = vaults.get(vid!)!
          const mMap = members.get(vid!)!
          if (conflictsLeft > 0) {
            conflictsLeft--
            return json({ error: 'sync_conflict', message: 'sync state changed' }, 409)
          }
          sentSnapshot = body.snapshot
          mMap.delete(targetId!)
          v.keyVersion += 1
          for (const [uid, wDek] of Object.entries(body.memberDeks as Record<string, string>)) {
            const cur = mMap.get(uid)!
            cur.wrappedDek = wDek
            cur.keyVersion = v.keyVersion
          }
          return json({ vaultId: vid, removedUserId: targetId, keyVersion: v.keyVersion, wrappedDek: body.memberDeks[actorId] })
        }
        throw new Error(`unexpected ${method} ${url}`)
      }),
    )

    const aliceAuth = useAuthStore()
    await aliceAuth.registerAccount({ inviteCode: 'i1', username: 'alice', masterPassword: 'Alice-Montagna-99!', iterations: FAST_ITERATIONS })
    const aliceShared = await aliceAuth.createSharedVault('Casa')
    const sharedVaultId = aliceShared.id

    // Registra Bob e Carol sullo stesso fake backend con logout intermedio
    await aliceAuth.logoutAccount()
    const bobReg = await aliceAuth.registerAccount({ inviteCode: 'i2', username: 'bob', masterPassword: 'Bob-Foresta-99!', iterations: FAST_ITERATIONS })
    const bobUserId = bobReg.session.user.id
    const bobExpectedFp = await computeSafetyFingerprint(bobReg.session.user.publicKey)

    await aliceAuth.logoutAccount()
    await aliceAuth.registerAccount({ inviteCode: 'i3', username: 'carol', masterPassword: 'Carol-Torrente-99!', iterations: FAST_ITERATIONS })

    // Alice verifica fingerprint e invita Bob e Carol
    await aliceAuth.logoutAccount()
    await aliceAuth.loginAccount({ username: 'alice', masterPassword: 'Alice-Montagna-99!' })
    const bobVerified = await aliceAuth.getShareFingerprintForUser('bob')
    // Dopo la verifica il server prova a sostituire la chiave: l'invito deve usare quella confermata
    const bobRecord = usersByName.get('bob')!
    const bobRealKey = bobRecord.publicKey
    bobRecord.publicKey = usersByName.get('carol')!.publicKey
    const invBob = await aliceAuth.inviteUserToVault(sharedVaultId, bobVerified)
    bobRecord.publicKey = bobRealKey
    expect(invBob.recipientFingerprint).toBe(bobExpectedFp)
    await aliceAuth.inviteUserToVault(sharedVaultId, await aliceAuth.getShareFingerprintForUser('carol'))

    // Snapshot v1 cifrato da Alice
    const payloadV1 = await encryptWithVaultDek(
      JSON.stringify({ hello: 'famiglia-v1' }),
      aliceAuth.getVaultDek(sharedVaultId)!,
      sharedVaultId,
      { keyVersion: 1 },
    )

    // Bob accetta invito e decifra v1
    await aliceAuth.logoutAccount()
    await aliceAuth.loginAccount({ username: 'bob', masterPassword: 'Bob-Foresta-99!' })
    const bobPending = await aliceAuth.listPendingVaultInvites()
    expect(bobPending).toHaveLength(1)
    await aliceAuth.acceptVaultInvite(bobPending[0]!)
    const bobOldDek = aliceAuth.getVaultDek(sharedVaultId)!
    expect(JSON.parse(await decryptWithVaultDek(payloadV1, bobOldDek, sharedVaultId))).toEqual({
      hello: 'famiglia-v1',
    })

    // Carol accetta invito
    await aliceAuth.logoutAccount()
    await aliceAuth.loginAccount({ username: 'carol', masterPassword: 'Carol-Torrente-99!' })
    const carolPending = await aliceAuth.listPendingVaultInvites()
    expect(carolPending).toHaveLength(1)
    await aliceAuth.acceptVaultInvite(carolPending[0]!)

    // Sul server ci sono i dati cifrati con la DEK v1; il primo tentativo trova una versione superata
    const apiMock = vi.mocked(createVaultSyncApi)
    const prevApi = apiMock.getMockImplementation()
    apiMock.mockImplementation(() => ({
      pull: vi.fn(async () => ({ changed: true as const, version: 3, payload: payloadV1 })),
      push: vi.fn(async () => ({ saved: true, version: 4 })),
    }))
    conflictsLeft = 1

    // Alice rimuove Bob -> rotazione keyVersion=2 per Alice e Carol (ECDH)
    await aliceAuth.logoutAccount()
    await aliceAuth.loginAccount({ username: 'alice', masterPassword: 'Alice-Montagna-99!' })
    // Un server che cambia la chiave di chi resta viene fermato
    const carolRecord = usersByName.get('carol')!
    const carolRealKey = carolRecord.publicKey
    carolRecord.publicKey = bobRecord.publicKey
    await expect(aliceAuth.removeMemberAndRotateVaultKey(sharedVaultId, bobUserId)).rejects.toBeInstanceOf(
      MemberKeyChangedError,
    )
    carolRecord.publicKey = carolRealKey
    // Su un dispositivo che non l'ha mai verificata si chiede conferma dell'impronta
    idbStore.delete(VAULT_KEY_PINS_KEY)
    const unverified = await aliceAuth.removeMemberAndRotateVaultKey(sharedVaultId, bobUserId).catch((e) => e)
    expect(unverified).toBeInstanceOf(UnverifiedMemberKeysError)
    const confirmed = Object.fromEntries(
      (unverified as UnverifiedMemberKeysError).members.map((m) => [m.userId, m.fingerprint]),
    )
    const rotated = await aliceAuth.removeMemberAndRotateVaultKey(sharedVaultId, bobUserId, confirmed)
    expect(rotated.keyVersion).toBe(2)
    apiMock.mockImplementation(prevApi!)

    // La rotazione porta con sé i dati ricifrati: chi resta li legge senza che il proprietario faccia altro
    expect(sentSnapshot!.baseVersion).toBe(3)
    expect(sentSnapshot!.payload.keyVersion).toBe(2)
    const resealed = await decryptWithVaultDek(sentSnapshot!.payload, aliceAuth.getVaultDek(sharedVaultId)!, sharedVaultId)
    expect(JSON.parse(resealed)).toEqual({ hello: 'famiglia-v1' })

    const payloadV2 = await encryptWithVaultDek(
      JSON.stringify({ hello: 'solo-alice-e-carol' }),
      aliceAuth.getVaultDek(sharedVaultId)!,
      sharedVaultId,
      { keyVersion: 2 },
    )

    // La vecchia DEK di Bob NON può decifrare il payload v2 (forward secrecy)
    await expect(decryptWithVaultDek(payloadV2, bobOldDek, sharedVaultId)).rejects.toThrow()

    // Carol effettua un nuovo login e sblocca trasparentemente la DEK ruotata via ECDH
    await aliceAuth.logoutAccount()
    await aliceAuth.loginAccount({ username: 'carol', masterPassword: 'Carol-Torrente-99!' })
    const carolRotatedDek = aliceAuth.getVaultDek(sharedVaultId)!
    expect(JSON.parse(await decryptWithVaultDek(payloadV2, carolRotatedDek, sharedVaultId))).toEqual({
      hello: 'solo-alice-e-carol',
    })
  })

  it('isola FinanceData in IndexedDB al cambio archivio (switchVault) e apre il vault giusto da push', async () => {
    const auth = useAuthStore()
    const finance = useFinanceStore()

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/health') {
          return new Response(JSON.stringify({ service: 'pocketly-sync', api: 2, authMode: 'accounts' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        throw new Error(`unexpected ${url}`)
      }),
    )

    const fakeSession = {
      accessToken: 'tok-mv-1',
      expiresIn: 900,
      sessionId: 's-mv-1',
      user: {
        id: 'u-1',
        username: 'alice',
        role: 'admin' as const,
        kdfSalt: 'c2FsdA==',
        kdfIterations: 600_000,
        publicKey: 'pub',
        encryptedPrivateKey: 'priv',
      },
      vaults: [
        { id: 'v-pers', kind: 'personal' as const, name: 'Personale', keyVersion: 1, role: 'owner' as const, wrappedDek: 'w1' },
        { id: 'v-fam', kind: 'shared' as const, name: 'Casa', keyVersion: 1, role: 'owner' as const, wrappedDek: 'w2' },
      ],
    }

    // Simula dati preesistenti nella chiave di default e crea accountVaults
    const initialPers = createDefaultData('it')
    initialPers.oneTimeExpenses.push({
      id: 'exp-pers-1',
      name: 'Spesa personale v1',
      amount: 1500,
      date: '2026-12-02',
      categoryId: initialPers.categories[0]!.id,
      paymentMethodId: initialPers.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    idbStore.set(FINANCE_DATA_KEY, initialPers)

    await auth.init()
    await auth.startUnlockedSession('it')
    expect(finance.data.oneTimeExpenses.map((e) => e.name)).toEqual(['Spesa personale v1'])

    // Popola i due vault in stato autenticato e migra Personale sotto finance-data:v-pers
    auth.accountUser = fakeSession.user
    auth.accountVaults = fakeSession.vaults
    await auth.switchVault('v-pers', 'it')
    expect(idbStore.get(ACTIVE_VAULT_ID_KEY)).toBe('v-pers')
    expect((idbStore.get(AUTH_VAULTS_META_KEY) as unknown[]).length).toBe(2)

    // Passa a Casa -> carica archivio pulito separato da Personale
    await auth.switchVault('v-fam', 'it')
    expect(auth.activeVaultId).toBe('v-fam')
    expect(finance.activeVaultId).toBe('v-fam')
    expect(finance.data.oneTimeExpenses).toEqual([])

    finance.saveOneTime({
      name: 'Spesa Casa condivisa',
      amount: 4200,
      date: '2026-12-02',
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    await finance.flush()
    expect(JSON.stringify(idbStore.get(financeDataKey('v-fam')))).toContain('Spesa Casa condivisa')
    expect(JSON.stringify(idbStore.get(financeDataKey('v-pers')))).not.toContain('Spesa Casa condivisa')

    // Torna a Personale -> ritrova la spesa personale originale intatta
    await auth.switchVault('v-pers', 'it')
    expect(finance.data.oneTimeExpenses.map((e) => e.name)).toEqual(['Spesa personale v1'])

    // Notifica con ?vault=v-fam cambia archivio prima di navigare
    const navCalls: string[] = []
    auth.handlePushNavigate('/ricorrenti?vault=v-fam', async (p) => {
      navCalls.push(p)
    })
    await vi.waitFor(() => expect(navCalls).toEqual(['/ricorrenti?vault=v-fam']))
    expect(auth.activeVaultId).toBe('v-fam')
    expect(finance.data.oneTimeExpenses.map((e) => e.name)).toEqual(['Spesa Casa condivisa'])
  })

  it('richiede unlockMasterKey dopo reload e distingue MasterKeyLockedError da HttpAuthError', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()
    await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    expect(auth.hasMasterKey).toBe(true)

    // Simula reload app (nuovo store Pinia, cookie sessione presente, masterEncKey assente in RAM)
    setActivePinia(createPinia())
    const reloadedAuth = useAuthStore()
    await reloadedAuth.refreshSession()
    expect(reloadedAuth.isAuthenticated).toBe(true)
    expect(reloadedAuth.hasMasterKey).toBe(false)

    await expect(reloadedAuth.createSharedVault('Casa')).rejects.toBeInstanceOf(MasterKeyLockedError)
    await expect(reloadedAuth.removeMemberAndRotateVaultKey('vault-shared', 'u-other')).rejects.toBeInstanceOf(
      MasterKeyLockedError,
    )

    // Password errata -> HttpAuthError, non sblocca
    await expect(reloadedAuth.unlockMasterKey('Password-Errata-99!')).rejects.toBeInstanceOf(HttpAuthError)
    expect(reloadedAuth.hasMasterKey).toBe(false)

    // Password corretta -> sblocca hasMasterKey e le DEK in RAM
    await reloadedAuth.unlockMasterKey('Casa-Fiori-92!')
    expect(reloadedAuth.hasMasterKey).toBe(true)
    expect(reloadedAuth.getVaultDek('vault-personal-1')).not.toBeNull()
  })

  it('switchVault sullo stesso archivio rilancia syncNow se era in sessionExpired senza fare dispose', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const getInfoMock = vi.mocked(getSyncServerInfo)
    const createApiMock = vi.mocked(createVaultSyncApi)
    const prevInfoImpl = getInfoMock.getMockImplementation()
    const prevApiImpl = createApiMock.getMockImplementation()
    const pullMock = vi
      .fn<() => Promise<{ changed: false }>>()
      .mockRejectedValueOnce(new HttpAuthError())
      .mockResolvedValueOnce({ changed: false })
    const pushMock = vi.fn(async () => ({ saved: true as const, version: 1 }))

    try {
      getInfoMock.mockResolvedValue({ available: true, api: 2, authMode: 'accounts' })
      createApiMock.mockReturnValue({ pull: pullMock, push: pushMock })

      const auth = useAuthStore()
      const finance = useFinanceStore()
      const sync = useSyncStore()
      const reg = await auth.registerAccount({
        inviteCode: 'inv-1',
        username: 'jonny',
        masterPassword: 'Casa-Fiori-92!',
        iterations: FAST_ITERATIONS,
      })
      const personalId = reg.session.vaults[0]!.id
      idbStore.set(syncConfigKey(personalId), {
        mode: 'account',
        vaultId: personalId,
        keyVersion: 1,
        vaultDek: reg.personalVaultDek,
        state: { version: 1, base: createDefaultData('it'), lastSyncedAt: '2026-12-01T00:00:00.000Z' },
      })

      await auth.switchVault(personalId, 'it')
      expect(sync.enabled).toBe(true)
      expect(sync.status).toBe('error')
      expect(sync.problem).toBe('sessionExpired')

      const disposeSpy = vi.spyOn(finance, 'dispose')
      await auth.switchVault(personalId, 'it')
      expect(disposeSpy).not.toHaveBeenCalled()
      expect(sync.status).toBe('synced')
      expect(sync.problem).toBeNull()
    } finally {
      if (prevInfoImpl) getInfoMock.mockImplementation(prevInfoImpl)
      else getInfoMock.mockReset().mockResolvedValue({ available: false, api: 0, authMode: 'legacy' })
      if (prevApiImpl) createApiMock.mockImplementation(prevApiImpl)
      else {
        createApiMock.mockReset().mockImplementation(() => ({
          pull: vi.fn(async () => ({ changed: false as const })),
          push: vi.fn(async () => ({ saved: true, version: 1 })),
        }))
      }
    }
  })

  it('startUnlockedSession non ripete refreshSession se accountSessionExpired è già true dopo sync.init', async () => {
    let refreshCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url === '/api/auth/refresh') {
          refreshCalls++
          return new Response(JSON.stringify({ error: 'unauthorized' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        throw new Error(`unexpected ${url}`)
      }),
    )

    const getInfoMock = vi.mocked(getSyncServerInfo)
    const createApiMock = vi.mocked(createVaultSyncApi)
    const prevInfoImpl = getInfoMock.getMockImplementation()
    const prevApiImpl = createApiMock.getMockImplementation()

    try {
      getInfoMock.mockResolvedValue({ available: true, api: 2, authMode: 'accounts' })
      const auth = useAuthStore()
      createApiMock.mockReturnValue({
        pull: async () => {
          await auth.refreshSession()
          throw new HttpAuthError()
        },
        push: async () => ({ saved: true as const, version: 1 }),
      })

      const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      idbStore.set(ACTIVE_VAULT_ID_KEY, 'v-pers')
      idbStore.set(AUTH_VAULTS_META_KEY, [{ id: 'v-pers', kind: 'personal', name: 'Personale', keyVersion: 1, role: 'owner' }])
      idbStore.set(syncConfigKey('v-pers'), {
        mode: 'account',
        vaultId: 'v-pers',
        keyVersion: 1,
        vaultDek: key,
        state: { version: 1, base: createDefaultData('it'), lastSyncedAt: '2026-12-01T00:00:00.000Z' },
      })

      await auth.init()
      await auth.startUnlockedSession('it')
      expect(auth.accountSessionExpired).toBe(true)
      expect(refreshCalls).toBe(1)
    } finally {
      if (prevInfoImpl) getInfoMock.mockImplementation(prevInfoImpl)
      else getInfoMock.mockReset().mockResolvedValue({ available: false, api: 0, authMode: 'legacy' })
      if (prevApiImpl) createApiMock.mockImplementation(prevApiImpl)
      else {
        createApiMock.mockReset().mockImplementation(() => ({
          pull: vi.fn(async () => ({ changed: false as const })),
          push: vi.fn(async () => ({ saved: true, version: 1 })),
        }))
      }
    }
  })

  it('unlockMasterKey ricollega best-effort il vault attivo online e riesce comunque offline', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const getInfoMock = vi.mocked(getSyncServerInfo)
    const createApiMock = vi.mocked(createVaultSyncApi)
    const prevInfoImpl = getInfoMock.getMockImplementation()
    const prevApiImpl = createApiMock.getMockImplementation()
    const pullMock = vi.fn<() => Promise<{ changed: true; version: number; payload: null }>>()
    const pushMock = vi.fn(async () => ({ saved: true as const, version: 1 }))

    try {
      getInfoMock.mockResolvedValue({ available: true, api: 2, authMode: 'accounts' })
      createApiMock.mockReturnValue({ pull: pullMock, push: pushMock })

      const initialAuth = useAuthStore()
      const reg = await initialAuth.registerAccount({
        inviteCode: 'inv-1',
        username: 'jonny',
        masterPassword: 'Casa-Fiori-92!',
        iterations: FAST_ITERATIONS,
      })
      const personalId = reg.session.vaults[0]!.id

      // Caso 1: rete non raggiungibile durante il reconnect -> sblocco locale riesce comunque
      setActivePinia(createPinia())
      const offlineAuth = useAuthStore()
      const offlineFinance = useFinanceStore()
      const offlineSync = useSyncStore()
      await offlineAuth.refreshSession()
      await offlineFinance.init('it', personalId)
      await offlineSync.init(personalId)
      expect(offlineSync.available).toBe(true)
      expect(offlineSync.enabled).toBe(false)

      pullMock.mockRejectedValueOnce(new HttpUnreachableError('offline'))
      await offlineAuth.unlockMasterKey('Casa-Fiori-92!')
      expect(offlineAuth.hasMasterKey).toBe(true)
      expect(offlineSync.enabled).toBe(false)

      // Caso 2: rete disponibile -> sblocco ricollega e sincronizza il vault attivo
      setActivePinia(createPinia())
      const onlineAuth = useAuthStore()
      const onlineFinance = useFinanceStore()
      const onlineSync = useSyncStore()
      await onlineAuth.refreshSession()
      await onlineFinance.init('it', personalId)
      await onlineSync.init(personalId)

      pullMock.mockResolvedValueOnce({ changed: true, version: 0, payload: null })
      await onlineAuth.unlockMasterKey('Casa-Fiori-92!')
      expect(onlineAuth.hasMasterKey).toBe(true)
      expect(onlineSync.enabled).toBe(true)
      expect(onlineSync.activeVaultId).toBe(personalId)
    } finally {
      if (prevInfoImpl) getInfoMock.mockImplementation(prevInfoImpl)
      else getInfoMock.mockReset().mockResolvedValue({ available: false, api: 0, authMode: 'legacy' })
      if (prevApiImpl) createApiMock.mockImplementation(prevApiImpl)
      else {
        createApiMock.mockReset().mockImplementation(() => ({
          pull: vi.fn(async () => ({ changed: false as const })),
          push: vi.fn(async () => ({ saved: true, version: 1 })),
        }))
      }
    }
  })

  it('leaveAccountSession preserva sync-config:<vaultId>, cancella metadati account e torna al vault locale', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()
    const finance = useFinanceStore()
    const reg = await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    const personalId = reg.session.vaults[0]!.id
    idbStore.set(syncConfigKey(personalId), {
      mode: 'account',
      vaultId: personalId,
      keyVersion: 1,
      vaultDek: reg.personalVaultDek,
      state: { version: 1, base: createDefaultData('it'), lastSyncedAt: '2026-12-01T00:00:00.000Z' },
    })
    await auth.switchVault(personalId, 'it')
    expect(finance.activeVaultId).toBe(personalId)
    expect(idbStore.has(ACTIVE_VAULT_ID_KEY)).toBe(true)

    await auth.leaveAccountSession('it')
    expect(auth.isAuthenticated).toBe(false)
    expect(finance.activeVaultId).toBeNull()
    expect(idbStore.has(ACTIVE_VAULT_ID_KEY)).toBe(false)
    expect(idbStore.has(AUTH_VAULTS_META_KEY)).toBe(false)
    expect(idbStore.has(syncConfigKey(personalId))).toBe(true)
  })


  it('un riavvio prima di confermare la Recovery Key non nasconde i dati già presenti', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const initial = createDefaultData('it')
    initial.oneTimeExpenses.push({
      id: 'exp-prima',
      name: 'Spesa di prima',
      amount: 1500,
      date: '2026-12-02',
      categoryId: initial.categories[0]!.id,
      paymentMethodId: initial.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    idbStore.set(FINANCE_DATA_KEY, initial)
    const auth = useAuthStore()
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    await vi.waitFor(() => expect(idbStore.get(ACTIVE_VAULT_ID_KEY)).toBe('vault-personal-1'))

    // La PWA viene chiusa nella schermata della Recovery Key: `switchVault` non è mai stato chiamato.
    setActivePinia(createPinia())
    const reloaded = useAuthStore()
    await reloaded.init()
    expect(reloaded.activeVaultId).toBe('vault-personal-1')
    await reloaded.startUnlockedSession('it')

    expect(useFinanceStore().data.oneTimeExpenses.map((e) => e.name)).toEqual(['Spesa di prima'])
  })


  it('la Recovery Key riapre anche gli archivi condivisi, pure dopo un cambio password', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()
    const reg = await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    const shared = await auth.createSharedVault('Famiglia')
    const sealed = await encryptWithVaultDek('dati di famiglia', auth.getVaultDek(shared.id)!, shared.id)

    await auth.changeAccountPassword({
      currentPassword: 'Casa-Fiori-92!',
      newPassword: 'Nuova-Chiave-99!',
      iterations: FAST_ITERATIONS,
    })
    await auth.logoutAccount()
    await auth.recoverAccount({
      username: 'jonny',
      resetToken: 'reset-tok-1',
      recoveryKey: reg.recoveryKey,
      newPassword: 'Terza-Chiave-77!',
      iterations: FAST_ITERATIONS,
    })

    const dek = auth.getVaultDek(shared.id)
    expect(dek).not.toBeNull()
    await expect(decryptWithVaultDek(sealed, dek!, shared.id)).resolves.toBe('dati di famiglia')
  })


  it('una Master Password attuale errata nel cambio password non parla di Recovery Key', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()
    await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    await expect(
      auth.changeAccountPassword({
        currentPassword: 'Password-Errata-99!',
        newPassword: 'Nuova-Chiave-99!',
        iterations: FAST_ITERATIONS,
      }),
    ).rejects.toBeInstanceOf(HttpAuthError)
  })


  it('il blocco locale non lascia su disco la chiave del vault', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    const auth = useAuthStore()
    await auth.init()
    await auth.startUnlockedSession('it')
    await auth.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    const key = syncConfigKey('vault-personal-1')
    idbStore.set(key, {
      mode: 'account',
      vaultId: 'vault-personal-1',
      keyVersion: 1,
      // Come la salva `stores/sync.ts` senza blocco: non estraibile
      vaultDek: await generateVaultDek(false),
      state: { version: 1, base: createDefaultData('it'), lastSyncedAt: '2026-12-02T10:00:00Z' },
    })

    await auth.enableLocalLock({ passphrase: 'passphrase-sicura-1', iterations: FAST_ITERATIONS })

    const record = idbStore.get(key) as Record<string, unknown>
    expect(isEncryptedSyncConfigRecord(record)).toBe(true)
    expect(Object.values(record).some((v) => v instanceof CryptoKey)).toBe(false)
  })

  it('attivare il blocco con un account richiede la Master Password se non è in memoria', async () => {
    const backend = createFakeBackend()
    vi.stubGlobal('fetch', backend.fetchMock)
    await useAuthStore().registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    setActivePinia(createPinia())
    const reloaded = useAuthStore()
    await reloaded.refreshSession()

    await expect(
      reloaded.enableLocalLock({ passphrase: 'passphrase-sicura-1', iterations: FAST_ITERATIONS }),
    ).rejects.toBeInstanceOf(MasterKeyLockedError)
    expect(reloaded.localLockEnabled).toBe(false)
  })


  it('due schede non ruotano il refresh token contemporaneamente', async () => {
    const backend = createFakeBackend()
    let running = 0
    let overlaps = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== '/api/auth/refresh') return backend.fetchMock(input, init)
      if (running++) overlaps++
      await new Promise((r) => setTimeout(r, 5))
      running--
      return backend.fetchMock(input, init)
    })
    // Web Locks condiviso dalle schede dello stesso sito: una richiesta alla volta per nome
    let queue: Promise<unknown> = Promise.resolve()
    const request = vi.fn((_name: string, task: () => Promise<unknown>) => {
      const result = queue.then(task)
      queue = result.catch(() => {})
      return result
    })
    vi.stubGlobal('navigator', { onLine: true, locks: { request } })

    const tabA = useAuthStore()
    await tabA.registerAccount({
      inviteCode: 'inv-1',
      username: 'jonny',
      masterPassword: 'Casa-Fiori-92!',
      iterations: FAST_ITERATIONS,
    })
    setActivePinia(createPinia())
    const tabB = useAuthStore()

    await Promise.all([tabA.refreshSession(), tabB.refreshSession()])

    expect(request).toHaveBeenCalledWith('pocketly-refresh', expect.any(Function))
    expect(overlaps).toBe(0)
  })
})
