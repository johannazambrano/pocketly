import { del, get, set } from 'idb-keyval'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { i18n } from '@/i18n'
import {
  createAuthApi,
  type AccountUser,
  type AuthMode,
  type AuthSessionPayload,
  type CreatedInvite,
  type CreatedVaultInvite,
  type DeviceSessionInfo,
  type InviteInfo,
  type PasswordResetTokenInfo,
  type ReceivedVaultInvite,
  type RemoveVaultMemberResult,
  type ServerHealthInfo,
  type VaultMembership,
  type VaultMembersResponse,
} from '@/services/auth/api'
import {
  assertValidMasterPassword,
  AuthUnlockError,
  checkWebAuthnPrfEnvironment,
  computeSafetyFingerprint,
  createWebAuthnPrfWrapper,
  decryptRecoveryBundle,
  decryptUserPrivateKey,
  deriveAccountKeys,
  encodeEcdhWrappedDek,
  encryptRecoveryBundle,
  encryptUserPrivateKey,
  evaluateWebAuthnPrf,
  generateLocalDataKey,
  generateRecoveryKey,
  generateUserEcdhKeyPair,
  generateVaultDek,
  importUserPrivateKey,
  importVaultDekRaw,
  InvalidPinError,
  isValidPin,
  LOCAL_KDF_ITERATIONS,
  MAX_PIN_ATTEMPTS,
  normalizeUsername,
  toNonExtractableLocalDataKey,
  unwrapKeyWithPassphrase,
  unwrapKeyWithPin,
  unwrapKeyWithPrfOutput,
  unwrapMemberVaultDek,
  unwrapVaultDek,
  unwrapVaultDekFromSender,
  wrapVaultDekForSelf,
  isSelfWrappedDek,
  isEcdhWrappedDek,
  WebAuthnPrfUnavailableError,
  wrapKeyWithPassphrase,
  wrapKeyWithPin,
  wrapVaultDek,
  wrapVaultDekForRecipient,
  type Pbkdf2KeyWrapper,
  type WebAuthnPrfEnvInput,
  type WebAuthnPrfKeyWrapper,
  AuthCryptoFormatError,
} from '@/services/authCrypto'
import {
  createAuthenticatedHttpClient,
  HttpApiError,
  HttpAuthError,
  HttpUnreachableError,
  type HttpCall,
} from '@/services/http'
import { createVaultSyncApi } from '@/services/sync/api'
import { decryptWithVaultDek, encryptWithVaultDek, isEncryptedBackupV2 } from '@/services/backupCrypto'
import {
  ACTIVE_VAULT_ID_KEY,
  clearLocalVaultKey,
  migrateLocalStorageToEncrypted,
  migrateLocalStorageToPlaintext,
  setLocalVaultKey,
} from '@/services/localVault'
import { useBackupStore } from '@/stores/backup'
import { useFinanceStore } from '@/stores/finance'
import { useNotificationsStore } from '@/stores/notifications'
import { useSyncStore } from '@/stores/sync'
import { useUiStore } from '@/stores/ui'
import { base64ToBytes } from '@/utils/base64'
import { clonePlain } from '@/utils/clone'

export const AUTH_LOCAL_CONFIG_KEY = 'auth-local-config'
export const AUTH_DEVICE_ID_KEY = 'auth-device-id'
export const AUTH_VAULTS_META_KEY = 'auth-vaults-meta'
/** Impronte delle chiavi pubbliche verificate su questo dispositivo, per id utente. */
export const VAULT_KEY_PINS_KEY = 'vault-key-pins'

export interface MemberKey {
  userId: string
  username: string
  fingerprint: string
}

/** Il server dà per un membro una chiave diversa da quella verificata: non le si affida la nuova DEK. */
export class MemberKeyChangedError extends Error {
  constructor(readonly username: string) {
    super('member public key changed')
    this.name = 'MemberKeyChangedError'
  }
}

/** Chiavi mai verificate su questo dispositivo: vanno confermate prima della rotazione. */
export class UnverifiedMemberKeysError extends Error {
  constructor(readonly members: MemberKey[]) {
    super('member public keys not verified on this device')
    this.name = 'UnverifiedMemberKeysError'
  }
}

/** Timeout di auto-lock in minuti (`0` = immediato in background, `null` = solo manuale). */
export type AutoLockMinutes = 0 | 1 | 5 | 15 | null

export const AUTO_LOCK_OPTIONS: readonly AutoLockMinutes[] = [0, 1, 5, 15, null]
export const DEFAULT_AUTO_LOCK_MINUTES: AutoLockMinutes = 5

export interface AuthLocalConfig {
  version: 1
  enabled: boolean
  username?: string
  autoLockMinutes: AutoLockMinutes
  passphraseWrapper: Pbkdf2KeyWrapper
  pinWrapper: Pbkdf2KeyWrapper | null
  pinFailedAttempts: number
  biometricWrapper: WebAuthnPrfKeyWrapper | null
}

const ACTIVITY_THROTTLE_MS = 1000
const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart'] as const

function isObj(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

function isValidAutoLockMinutes(raw: unknown): raw is AutoLockMinutes {
  return raw === 0 || raw === 1 || raw === 5 || raw === 15 || raw === null
}

function isValidAuthLocalConfig(raw: unknown): raw is AuthLocalConfig {
  if (!isObj(raw)) return false
  if (raw.version !== 1 || raw.enabled !== true) return false
  if (!isObj(raw.passphraseWrapper)) return false
  if (typeof raw.pinFailedAttempts !== 'number' || !Number.isInteger(raw.pinFailedAttempts) || raw.pinFailedAttempts < 0) {
    return false
  }
  return true
}

export class MasterKeyLockedError extends Error {
  constructor() {
    super('master key locked')
    this.name = 'MasterKeyLockedError'
  }
}

export function isSafeAppPath(url: string): boolean {
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.startsWith('/\\')
}

export const useAuthStore = defineStore('auth', () => {
  const finance = useFinanceStore()
  const sync = useSyncStore()
  const notifications = useNotificationsStore()
  const backup = useBackupStore()
  const ui = useUiStore()

  const config = ref<AuthLocalConfig | null>(null)
  const ready = ref(false)
  const locked = ref(false)
  const pinDestroyed = ref(false)
  const pendingNavigateUrl = ref<string | null>(null)

  const localLockEnabled = computed(() => Boolean(config.value?.enabled))
  const username = computed(() => config.value?.username || 'pocketly-local')
  const hasPin = computed(() => Boolean(config.value?.pinWrapper))
  const hasBiometric = computed(() => Boolean(config.value?.biometricWrapper))
  const pinFailedAttempts = computed(() => config.value?.pinFailedAttempts ?? 0)
  const pinAttemptsRemaining = computed(() => Math.max(0, MAX_PIN_ATTEMPTS - pinFailedAttempts.value))
  const autoLockMinutes = computed<AutoLockMinutes>(() =>
    config.value ? config.value.autoLockMinutes : DEFAULT_AUTO_LOCK_MINUTES,
  )
  const biometricEnvironment = computed(() => checkWebAuthnPrfEnvironment())
  const canUnlockWithBiometric = computed(() => hasBiometric.value && biometricEnvironment.value.supported)

  let initPromise: Promise<void> | null = null
  let lockPromise: Promise<void> | null = null
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let hiddenAt: number | null = null
  let lastActivityAt = 0
  let monitoring = false

  // --- Stato Account Zero-Knowledge (solo in RAM) ---------------------------
  const authApi = createAuthApi()
  const accountUser = ref<AccountUser | null>(null)
  const accountVaults = ref<VaultMembership[]>([])
  const activeVaultId = ref<string | null>(null)
  const accountSessionId = ref<string | null>(null)
  const serverAuthMode = ref<AuthMode | null>(null)
  const accountSessionExpired = ref(false)
  const hasAccessToken = ref(false)
  const hasMasterKey = ref(false)

  let accessToken: string | null = null
  let accessTokenExpiresAt = 0
  let masterEncKey: CryptoKey | null = null
  /** Estraibili: col blocco locale vanno salvate dentro la parte cifrata. `masterEncKey` le riaprirebbe comunque. */
  const vaultDeks = new Map<string, CryptoKey>()
  const vaultKeyVersions = new Map<string, number>()
  let refreshInFlight: Promise<string | null> | null = null

  function setMasterEncKey(key: CryptoKey | null): void {
    masterEncKey = key
    hasMasterKey.value = key !== null
  }

  const isAuthenticated = computed(() => accountUser.value !== null && !accountSessionExpired.value)
  const isAdmin = computed(() => accountUser.value?.role === 'admin')
  const activeVault = computed<VaultMembership | null>(
    () => accountVaults.value.find((v) => v.id === activeVaultId.value) ?? accountVaults.value[0] ?? null,
  )

  function clearAccountSecrets(): void {
    accessToken = null
    accessTokenExpiresAt = 0
    hasAccessToken.value = false
    setMasterEncKey(null)
    vaultDeks.clear()
    vaultKeyVersions.clear()
    refreshInFlight = null
  }

  async function unlockVaultDeksFromList(
    vaults: VaultMembership[],
    user: AccountUser,
    encKey: CryptoKey,
    options?: { ignoreFailures?: boolean; reset?: boolean },
  ): Promise<void> {
    if (options?.reset) {
      vaultDeks.clear()
      vaultKeyVersions.clear()
    } else {
      const keyVersions = new Map(vaults.map((v) => [v.id, v.keyVersion]))
      for (const id of [...vaultDeks.keys()]) {
        // Via anche le DEK di prima di una rotazione: senza la nuova, meglio nessuna chiave che quella vecchia.
        if (keyVersions.get(id) !== vaultKeyVersions.get(id)) {
          vaultDeks.delete(id)
          vaultKeyVersions.delete(id)
        }
      }
    }

    for (const v of vaults) {
      if (vaultDeks.has(v.id) && vaultKeyVersions.get(v.id) === v.keyVersion) continue
      try {
        const dek = await unwrapMemberVaultDek(
          {
            vaultId: v.id,
            wrappedDek: v.wrappedDek,
            masterEncKey: encKey,
            encryptedPrivateKey: user.encryptedPrivateKey,
            username: user.username,
          },
          { extractable: true },
        )
        vaultDeks.set(v.id, dek)
        vaultKeyVersions.set(v.id, v.keyVersion)
      } catch (err) {
        if (!options?.ignoreFailures) throw err
      }
    }
  }

  /** Chiave privata dell'utente per il tempo di `use`, poi azzerata. */
  async function withOwnPrivateKey<T>(use: (pkcs8: Uint8Array<ArrayBuffer>) => Promise<T>): Promise<T> {
    const user = accountUser.value
    if (!user) throw new HttpAuthError()
    if (!masterEncKey) throw new MasterKeyLockedError()
    const privBytes = await decryptUserPrivateKey(user.encryptedPrivateKey, masterEncKey, user.username)
    try {
      return await use(privBytes)
    } finally {
      privBytes.fill(0)
    }
  }

  async function persistVaultMeta(vaults: VaultMembership[], selectedId: string | null): Promise<void> {
    try {
      const meta = vaults.map((v) => ({
        id: v.id,
        kind: v.kind,
        name: v.name,
        keyVersion: v.keyVersion,
        role: v.role,
      }))
      await set(AUTH_VAULTS_META_KEY, meta)
      if (selectedId) {
        await set(ACTIVE_VAULT_ID_KEY, selectedId)
      }
    } catch {
      // Metadati opzionali per boot offline multi-vault.
    }
  }

  function clearAccountState(): void {
    clearAccountSecrets()
    accountUser.value = null
    accountVaults.value = []
    activeVaultId.value = null
    accountSessionId.value = null
    accountSessionExpired.value = false
    void del(ACTIVE_VAULT_ID_KEY).catch(() => {})
    void del(AUTH_VAULTS_META_KEY).catch(() => {})
  }

  function applySessionPayload(payload: AuthSessionPayload): void {
    accessToken = payload.accessToken
    accessTokenExpiresAt = Date.now() + payload.expiresIn * 1000
    hasAccessToken.value = true
    accountSessionId.value = payload.sessionId
    accountUser.value = payload.user
    accountVaults.value = payload.vaults
    accountSessionExpired.value = false
    if (!activeVaultId.value || !payload.vaults.some((v) => v.id === activeVaultId.value)) {
      const personal = payload.vaults.find((v) => v.kind === 'personal')
      activeVaultId.value = personal?.id ?? payload.vaults[0]?.id ?? null
    }
    void persistVaultMeta(payload.vaults, activeVaultId.value)
  }

  function getValidRamToken(): string | null {
    if (!accessToken) return null
    if (Date.now() >= accessTokenExpiresAt - 15_000) return null
    return accessToken
  }

  /**
   * Ogni refresh ruota il token nel cookie, che le schede condividono: due richieste insieme lo presentano due volte
   * e il server le legge come un furto, chiudendo la sessione. Con Web Locks la seconda parte dopo la prima.
   */
  function rotateRefreshToken(): Promise<AuthSessionPayload> {
    const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
    return locks ? locks.request('pocketly-refresh', () => authApi.refresh()) : authApi.refresh()
  }

  async function refreshSession(): Promise<string | null> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return null
    }
    if (refreshInFlight) return refreshInFlight
    refreshInFlight = (async () => {
      try {
        const session = await rotateRefreshToken()
        applySessionPayload(session)
        if (masterEncKey) {
          await unlockVaultDeksFromList(session.vaults, session.user, masterEncKey, { ignoreFailures: true })
        }
        return session.accessToken
      } catch (e) {
        if (e instanceof HttpAuthError) {
          accessToken = null
          accessTokenExpiresAt = 0
          hasAccessToken.value = false
          accountSessionExpired.value = true
          return null
        }
        if (e instanceof HttpUnreachableError) {
          return null
        }
        return null
      }
    })().finally(() => {
      refreshInFlight = null
    })
    return refreshInFlight
  }

  const authenticatedCall: HttpCall = createAuthenticatedHttpClient({
    baseUrl: '/api',
    getAccessToken: () => getValidRamToken(),
    refreshAccessToken: refreshSession,
  })

  async function runWithToken<T>(fn: (token: string) => Promise<T>): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new HttpUnreachableError('offline')
    }
    let token = getValidRamToken()
    if (!token) {
      token = await refreshSession()
      if (!token) throw new HttpAuthError()
    }
    try {
      return await fn(token)
    } catch (e) {
      if (!(e instanceof HttpAuthError)) throw e
      const nextToken = await refreshSession()
      if (!nextToken) throw e
      return fn(nextToken)
    }
  }

  async function getOrCreateDeviceId(): Promise<string> {
    try {
      const existing = await get<unknown>(AUTH_DEVICE_ID_KEY)
      if (typeof existing === 'string' && existing.length >= 8 && existing.length <= 128) {
        return existing
      }
    } catch {
      // Fallback in memoria se IndexedDB non è disponibile.
    }
    const generated =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `dev-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
    try {
      await set(AUTH_DEVICE_ID_KEY, generated)
    } catch {
      // Non bloccante.
    }
    return generated
  }

  function defaultDeviceName(): string {
    if (typeof navigator === 'undefined') return 'Pocketly Web'
    const ua = navigator.userAgent || ''
    if (/iPhone/i.test(ua)) return 'iPhone'
    if (/iPad/i.test(ua)) return 'iPad'
    if (/Android/i.test(ua)) return 'Android'
    if (/Mac OS X|Macintosh/i.test(ua)) return 'Mac'
    if (/Windows/i.test(ua)) return 'Windows PC'
    if (/Linux/i.test(ua)) return 'Linux PC'
    return 'Pocketly Web'
  }

  async function persistConfig(next: AuthLocalConfig): Promise<void> {
    const clean = clonePlain(next)
    config.value = clean
    await set(AUTH_LOCAL_CONFIG_KEY, clean)
  }

  async function startUnlockedSession(locale: string = i18n.global.locale.value): Promise<void> {
    const bootVaultId = activeVaultId.value ?? null
    const bootKind = accountVaults.value.find((v) => v.id === bootVaultId)?.kind
    await finance.init(locale, bootVaultId, { adoptDefaultData: bootKind === 'personal' })
    if (finance.loadError) return
    await Promise.all([backup.init(bootVaultId), sync.init(bootVaultId), notifications.init(bootVaultId)])
    if (accountVaults.value.length > 0 && !isAuthenticated.value && !accountSessionExpired.value && sync.available !== false) {
      void refreshSession()
    }
  }

  async function switchVault(
    targetVaultId: string,
    locale: string = i18n.global.locale.value,
  ): Promise<void> {
    const target = accountVaults.value.find((v) => v.id === targetVaultId)
    if (!target) return
    if (activeVaultId.value === targetVaultId && finance.ready && finance.activeVaultId === targetVaultId) {
      const dek = vaultDeks.get(targetVaultId)
      if (!sync.enabled && sync.available && dek) {
        await sync.connectAccountVault(targetVaultId, dek, target.keyVersion)
      } else if (sync.enabled && (sync.problem !== null || sync.status !== 'synced')) {
        await sync.syncNow()
      }
      return
    }
    sync.pauseForLock()
    notifications.cleanup()
    backup.cleanup()
    await sync.waitForIdle()
    await finance.dispose()

    activeVaultId.value = targetVaultId
    await persistVaultMeta(accountVaults.value, targetVaultId)
    await finance.init(locale, targetVaultId, { adoptDefaultData: target.kind === 'personal' })
    if (finance.loadError) return
    await Promise.all([backup.init(targetVaultId), sync.init(targetVaultId), notifications.init(targetVaultId)])

    const dek = vaultDeks.get(targetVaultId)
    if (!sync.enabled && sync.available && dek) {
      await sync.connectAccountVault(targetVaultId, dek, target.keyVersion)
    }
  }

  /**
   * Chiude la sessione account corrente e riporta l'app sull'archivio locale (`null`),
   * preservando `sync-config:<vaultId>` in IndexedDB per il merge a 3 vie al rientro.
   */
  async function leaveAccountSession(
    locale: string = i18n.global.locale.value,
    options?: { callLogoutApi?: boolean },
  ): Promise<void> {
    if (options?.callLogoutApi !== false) {
      try {
        await notifications.leaveServer()
      } catch {
        // Best-effort se la sessione è già scaduta o offline.
      }
    }
    sync.pauseForLock()
    await sync.waitForIdle()
    if (options?.callLogoutApi !== false) {
      await logoutAccount()
    } else {
      clearAccountState()
    }
    if (finance.activeVaultId !== null) {
      notifications.cleanup()
      backup.cleanup()
      await finance.dispose()
      await finance.init(locale, null)
      if (!finance.loadError) {
        await Promise.all([backup.init(null), sync.init(null), notifications.init(null)])
      }
    }
  }

  async function loadConfig(): Promise<void> {
    config.value = null
    clearLocalVaultKey()
    let stored: unknown
    try {
      stored = await get<unknown>(AUTH_LOCAL_CONFIG_KEY)
    } catch {
      stored = undefined
    }

    if (isValidAuthLocalConfig(stored)) {
      config.value = {
        ...stored,
        autoLockMinutes: isValidAutoLockMinutes(stored.autoLockMinutes)
          ? stored.autoLockMinutes
          : DEFAULT_AUTO_LOCK_MINUTES,
      }
      locked.value = true
      pinDestroyed.value = false
    } else {
      config.value = null
      locked.value = false
      pinDestroyed.value = false
    }

    try {
      const savedVaultId = await get<unknown>(ACTIVE_VAULT_ID_KEY)
      const savedMeta = await get<unknown>(AUTH_VAULTS_META_KEY)
      if (Array.isArray(savedMeta) && savedMeta.length > 0 && accountVaults.value.length === 0) {
        accountVaults.value = savedMeta
          .filter(
            (v): v is Omit<VaultMembership, 'wrappedDek'> =>
              typeof v === 'object' &&
              v !== null &&
              typeof (v as VaultMembership).id === 'string' &&
              typeof (v as VaultMembership).name === 'string',
          )
          .map((v) => ({ ...v, wrappedDek: '' }))
      }
      if (typeof savedVaultId === 'string' && savedVaultId.trim()) {
        activeVaultId.value = savedVaultId.trim()
      }
    } catch {
      // Metadati multi-vault assenti o non validi.
    }

    ready.value = true
  }

  function init(): Promise<void> {
    initPromise ??= loadConfig()
    return initPromise
  }

  // --- Auto-lock monitoring ------------------------------------------------

  function clearIdleTimer(): void {
    clearTimeout(idleTimer)
    idleTimer = undefined
  }

  function scheduleIdleTimer(delayMs: number): void {
    clearIdleTimer()
    if (!localLockEnabled.value || locked.value) return
    const ms = Math.max(0, delayMs)
    idleTimer = setTimeout(() => {
      void lock()
    }, ms)
  }

  function onActivity(): void {
    const minutes = autoLockMinutes.value
    if (!localLockEnabled.value || locked.value || minutes === null || minutes <= 0) return
    const now = Date.now()
    if (now - lastActivityAt < ACTIVITY_THROTTLE_MS && idleTimer !== undefined) return
    lastActivityAt = now
    scheduleIdleTimer(minutes * 60_000)
  }

  function onVisibilityChange(): void {
    if (typeof document === 'undefined' || !localLockEnabled.value || locked.value) return
    const minutes = autoLockMinutes.value
    if (minutes === null) return

    if (document.visibilityState === 'hidden') {
      if (minutes === 0) {
        clearIdleTimer()
        void lock()
      } else {
        hiddenAt = Date.now()
      }
      return
    }

    if (document.visibilityState === 'visible' && hiddenAt !== null && minutes > 0) {
      const elapsed = Date.now() - hiddenAt
      hiddenAt = null
      const limitMs = minutes * 60_000
      if (elapsed >= limitMs) {
        clearIdleTimer()
        void lock()
      } else {
        scheduleIdleTimer(limitMs - elapsed)
      }
    }
  }

  function startAutoLockMonitoring(): void {
    stopAutoLockMonitoring()
    if (!localLockEnabled.value || locked.value) return
    const minutes = autoLockMinutes.value
    if (minutes === null) return

    monitoring = true
    hiddenAt = null
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (minutes > 0) {
      lastActivityAt = Date.now()
      scheduleIdleTimer(minutes * 60_000)
      if (typeof window !== 'undefined') {
        for (const evt of ACTIVITY_EVENTS) {
          window.addEventListener(evt, onActivity, { passive: true })
        }
      }
    }
  }

  function stopAutoLockMonitoring(): void {
    clearIdleTimer()
    hiddenAt = null
    if (!monitoring) return
    monitoring = false
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      for (const evt of ACTIVITY_EVENTS) {
        window.removeEventListener(evt, onActivity)
      }
    }
  }

  // --- Blocco e sblocco ----------------------------------------------------

  async function completeUnlock(dataKey: CryptoKey, resetPinCounter: boolean, locale?: string): Promise<void> {
    if (resetPinCounter && config.value && config.value.pinFailedAttempts > 0 && config.value.pinWrapper !== null) {
      await persistConfig({ ...config.value, pinFailedAttempts: 0 })
    }
    pinDestroyed.value = false
    setLocalVaultKey(dataKey)
    try {
      await startUnlockedSession(locale)
    } catch (e) {
      clearLocalVaultKey()
      throw e
    }
    locked.value = false
    startAutoLockMonitoring()
  }

  async function unlockWithPassphrase(passphrase: string, locale?: string): Promise<void> {
    if (!config.value?.enabled) return
    const key = await unwrapKeyWithPassphrase(config.value.passphraseWrapper, passphrase, { extractable: false })
    await completeUnlock(key, true, locale)
  }

  async function unlockWithPin(pin: string, locale?: string): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled || !cfg.pinWrapper) {
      throw new AuthUnlockError('PIN not enabled')
    }
    if (!isValidPin(pin)) {
      throw new InvalidPinError()
    }
    try {
      const key = await unwrapKeyWithPin(cfg.pinWrapper, pin, { extractable: false })
      await completeUnlock(key, true, locale)
    } catch (e) {
      if (e instanceof AuthUnlockError) {
        const nextAttempts = cfg.pinFailedAttempts + 1
        if (nextAttempts >= MAX_PIN_ATTEMPTS) {
          await persistConfig({
            ...cfg,
            pinWrapper: null,
            pinFailedAttempts: MAX_PIN_ATTEMPTS,
          })
          pinDestroyed.value = true
        } else {
          await persistConfig({
            ...cfg,
            pinFailedAttempts: nextAttempts,
          })
        }
      }
      throw e
    }
  }

  async function unlockWithBiometric(options?: {
    credentials?: Pick<CredentialsContainer, 'get'>
    env?: WebAuthnPrfEnvInput
    locale?: string
  }): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled || !cfg.biometricWrapper) {
      throw new WebAuthnPrfUnavailableError('unsupported', 'Biometric unlock is not enabled')
    }
    const wrapper = cfg.biometricWrapper
    const prfSalt = base64ToBytes(wrapper.prfSalt)
    const prfOutput = await evaluateWebAuthnPrf(wrapper.credentialId, prfSalt, options)
    let key: CryptoKey
    try {
      key = await unwrapKeyWithPrfOutput(wrapper, prfOutput, { extractable: false })
    } finally {
      prfOutput.fill(0)
    }
    await completeUnlock(key, true, options?.locale)
  }

  async function performLock(): Promise<void> {
    if (!localLockEnabled.value || locked.value) return
    stopAutoLockMonitoring()
    ui.closeQuickAdd()
    ui.closeSearch()
    ui.answerConfirm(false)
    sync.pauseForLock()
    notifications.cleanup()
    backup.cleanup()
    // Reset finance prima di cancellare la chiave in RAM per poter cifrare eventuali modifiche in sospeso.
    await finance.resetForLock()
    clearLocalVaultKey()
    clearAccountSecrets()
    locked.value = true
  }

  function lock(): Promise<void> {
    if (!localLockEnabled.value || locked.value) return Promise.resolve()
    lockPromise ??= performLock().finally(() => {
      lockPromise = null
    })
    return lockPromise
  }

  function dispose(): void {
    stopAutoLockMonitoring()
    clearLocalVaultKey()
    clearAccountState()
    serverAuthMode.value = null
    config.value = null
    initPromise = null
    lockPromise = null
    pendingNavigateUrl.value = null
    ready.value = false
    locked.value = false
    pinDestroyed.value = false
  }

  // --- Coda navigazione notifiche (POCKETLY_NAVIGATE) ----------------------

  function queueNavigation(url: string): void {
    if (!isSafeAppPath(url)) return
    pendingNavigateUrl.value = url
  }

  function parsePushTarget(rawUrl: string): { path: string; vaultId: string | null } {
    try {
      const parsed = new URL(rawUrl, 'https://pocketly.local')
      const vid = parsed.searchParams.get('vault')?.trim() || null
      return { path: parsed.pathname + parsed.search + parsed.hash, vaultId: vid }
    } catch {
      return { path: rawUrl, vaultId: null }
    }
  }

  async function navigateWithVault(rawUrl: string, navigate: (path: string) => void | Promise<unknown>): Promise<void> {
    const { path, vaultId } = parsePushTarget(rawUrl)
    if (vaultId && accountVaults.value.some((v) => v.id === vaultId) && activeVaultId.value !== vaultId) {
      await switchVault(vaultId)
    }
    await navigate(path)
  }

  function handlePushNavigate(url: string, navigate: (path: string) => void | Promise<unknown>): void {
    if (!isSafeAppPath(url)) return
    if (!ready.value || locked.value) {
      pendingNavigateUrl.value = url
      return
    }
    void navigateWithVault(url, navigate)
  }

  function flushPendingNavigation(navigate: (path: string) => void | Promise<unknown>): boolean {
    if (!ready.value || locked.value || !pendingNavigateUrl.value) return false
    const target = pendingNavigateUrl.value
    pendingNavigateUrl.value = null
    void navigateWithVault(target, navigate)
    return true
  }

  // --- Gestione configurazione blocco locale -------------------------------

  async function enableLocalLock(options: {
    passphrase: string
    pin?: string | null
    autoLockMinutes?: AutoLockMinutes
    username?: string
    iterations?: number
  }): Promise<void> {
    // Con un account le chiavi dei vault vanno cifrate dal blocco: per riaprirle serve la Master Password.
    if (accountVaults.value.length > 0 && !masterEncKey) throw new MasterKeyLockedError()
    const masterKey = await generateLocalDataKey(true)
    const passphraseWrapper = await wrapKeyWithPassphrase(masterKey, options.passphrase, {
      iterations: options.iterations,
    })
    const pinWrapper = options.pin
      ? await wrapKeyWithPin(masterKey, options.pin, { iterations: options.iterations })
      : null
    const sessionKey = await toNonExtractableLocalDataKey(masterKey)

    await finance.flush()
    const nextConfig: AuthLocalConfig = {
      version: 1,
      enabled: true,
      ...(options.username ? { username: options.username } : {}),
      autoLockMinutes: isValidAutoLockMinutes(options.autoLockMinutes)
        ? options.autoLockMinutes
        : DEFAULT_AUTO_LOCK_MINUTES,
      passphraseWrapper,
      pinWrapper,
      pinFailedAttempts: 0,
      biometricWrapper: null,
    }

    const knownIds = accountVaults.value.map((v) => v.id)
    if (activeVaultId.value && !knownIds.includes(activeVaultId.value)) knownIds.push(activeVaultId.value)
    await migrateLocalStorageToEncrypted(
      sessionKey,
      [[AUTH_LOCAL_CONFIG_KEY, clonePlain(nextConfig)]],
      knownIds,
      (vaultId) => vaultDeks.get(vaultId) ?? null,
    )
    setLocalVaultKey(sessionKey)
    config.value = clonePlain(nextConfig)
    locked.value = false
    pinDestroyed.value = false
    ready.value = true
    startAutoLockMonitoring()
  }

  async function disableLocalLock(passphrase: string): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    const key = await unwrapKeyWithPassphrase(cfg.passphraseWrapper, passphrase, { extractable: false })
    await finance.flush()
    const knownIds = accountVaults.value.map((v) => v.id)
    if (activeVaultId.value && !knownIds.includes(activeVaultId.value)) knownIds.push(activeVaultId.value)
    await migrateLocalStorageToPlaintext(key, [], knownIds)
    await del(AUTH_LOCAL_CONFIG_KEY)
    stopAutoLockMonitoring()
    clearLocalVaultKey()
    config.value = null
    locked.value = false
    pinDestroyed.value = false
  }

  async function setAutoLockMinutes(minutes: AutoLockMinutes): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    const normalized = isValidAutoLockMinutes(minutes) ? minutes : DEFAULT_AUTO_LOCK_MINUTES
    await persistConfig({ ...cfg, autoLockMinutes: normalized })
    if (!locked.value) startAutoLockMonitoring()
  }

  async function changePassphrase(
    currentPassphrase: string,
    newPassphrase: string,
    options?: { iterations?: number },
  ): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    const dataKey = await unwrapKeyWithPassphrase(cfg.passphraseWrapper, currentPassphrase, { extractable: true })
    const nextWrapper = await wrapKeyWithPassphrase(dataKey, newPassphrase, options)
    await persistConfig({ ...cfg, passphraseWrapper: nextWrapper })
  }

  async function setPin(
    passphrase: string,
    pin: string,
    options?: { iterations?: number },
  ): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    if (!isValidPin(pin)) throw new InvalidPinError()
    const dataKey = await unwrapKeyWithPassphrase(cfg.passphraseWrapper, passphrase, { extractable: true })
    const pinWrapper = await wrapKeyWithPin(dataKey, pin, options)
    await persistConfig({ ...cfg, pinWrapper, pinFailedAttempts: 0 })
    pinDestroyed.value = false
  }

  async function removePin(): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    await persistConfig({ ...cfg, pinWrapper: null, pinFailedAttempts: 0 })
    pinDestroyed.value = false
  }

  async function enableBiometric(
    passphrase: string,
    options?: {
      rpName?: string
      userName?: string
      userDisplayName?: string
      credentials?: Pick<CredentialsContainer, 'create' | 'get'>
      env?: WebAuthnPrfEnvInput
    },
  ): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    const envStatus = checkWebAuthnPrfEnvironment(options?.env)
    if (!envStatus.supported) throw new WebAuthnPrfUnavailableError(envStatus.reason)
    const dataKey = await unwrapKeyWithPassphrase(cfg.passphraseWrapper, passphrase, { extractable: true })
    const wrapper = await createWebAuthnPrfWrapper(dataKey, {
      ...options,
      userName: options?.userName ?? username.value,
    })
    await persistConfig({ ...cfg, biometricWrapper: wrapper })
  }

  async function removeBiometric(): Promise<void> {
    const cfg = config.value
    if (!cfg?.enabled) return
    await persistConfig({ ...cfg, biometricWrapper: null })
  }

  // --- Azioni Account Zero-Knowledge (Livello B) ---------------------------

  async function checkServerAuthMode(): Promise<ServerHealthInfo> {
    const info = await authApi.getHealth()
    serverAuthMode.value = info.available ? info.authMode : null
    return info
  }

  async function registerAccount(input: {
    inviteCode: string
    username: string
    masterPassword: string
    vaultName?: string
    deviceName?: string
    iterations?: number
  }): Promise<{ recoveryKey: string; session: AuthSessionPayload; personalVaultDek: CryptoKey }> {
    const cleanUsername = normalizeUsername(input.username)
    if (!cleanUsername) throw new Error('invalid username')
    assertValidMasterPassword(input.masterPassword)

    const derived = await deriveAccountKeys(
      input.masterPassword,
      undefined,
      input.iterations ?? LOCAL_KDF_ITERATIONS,
    )
    const keypair = await generateUserEcdhKeyPair()
    const extractableDek = await generateVaultDek(true)
    const recoveryKey = generateRecoveryKey()
    let encryptedPrivateKey: string
    let wrappedDek: string
    let encryptedRecoveryBlob: string
    try {
      encryptedPrivateKey = await encryptUserPrivateKey(keypair.privateKeyPkcs8, derived.masterEncKey, cleanUsername)
      wrappedDek = await wrapVaultDek(extractableDek, derived.masterEncKey)
      encryptedRecoveryBlob = await encryptRecoveryBundle(
        { privateKeyPkcs8: keypair.privateKeyPkcs8, personalVaultDek: extractableDek },
        recoveryKey,
      )
    } finally {
      keypair.privateKeyPkcs8.fill(0)
    }

    const deviceId = await getOrCreateDeviceId()
    const session = await authApi.register({
      inviteCode: input.inviteCode.trim(),
      username: cleanUsername,
      kdfSalt: derived.salt,
      kdfIterations: derived.iterations,
      authKey: derived.authKey,
      publicKey: keypair.publicKey,
      encryptedPrivateKey,
      encryptedRecoveryBlob,
      wrappedDek,
      vaultName: input.vaultName,
      deviceId,
      deviceName: (input.deviceName ?? defaultDeviceName()).trim().slice(0, 120) || 'Pocketly Web',
    })

    setMasterEncKey(derived.masterEncKey)
    vaultDeks.clear()
    vaultKeyVersions.clear()
    const personalVault = session.vaults.find((v) => v.kind === 'personal') ?? session.vaults[0]
    let personalVaultDek: CryptoKey | null = null
    for (const v of session.vaults) {
      const unwrapped = await unwrapVaultDek(v.wrappedDek, derived.masterEncKey, { extractable: true })
      vaultDeks.set(v.id, unwrapped)
      vaultKeyVersions.set(v.id, v.keyVersion)
      if (personalVault && v.id === personalVault.id) personalVaultDek = unwrapped
    }
    if (!personalVaultDek) {
      personalVaultDek = extractableDek
    }
    applySessionPayload(session)
    serverAuthMode.value = 'accounts'

    if (config.value?.enabled) {
      await persistConfig({ ...config.value, username: cleanUsername })
    }

    return { recoveryKey, session, personalVaultDek }
  }

  async function loginAccount(input: {
    username: string
    masterPassword: string
    deviceName?: string
  }): Promise<{ session: AuthSessionPayload; vaultDeks: Map<string, CryptoKey> }> {
    const cleanUsername = normalizeUsername(input.username)
    if (!cleanUsername) throw new Error('invalid username')
    const params = await authApi.getKdfParams(cleanUsername)
    const derived = await deriveAccountKeys(input.masterPassword, params.salt, params.iterations)
    const deviceId = await getOrCreateDeviceId()
    const session = await authApi.login({
      username: cleanUsername,
      authKey: derived.authKey,
      deviceId,
      deviceName: (input.deviceName ?? defaultDeviceName()).trim().slice(0, 120) || 'Pocketly Web',
    })

    setMasterEncKey(derived.masterEncKey)
    await unlockVaultDeksFromList(session.vaults, session.user, derived.masterEncKey, { reset: true })
    applySessionPayload(session)
    serverAuthMode.value = 'accounts'

    if (config.value?.enabled) {
      await persistConfig({ ...config.value, username: cleanUsername })
    }

    return { session, vaultDeks: new Map(vaultDeks) }
  }

  async function logoutAccount(): Promise<void> {
    try {
      await authApi.logout(accessToken)
    } catch {
      // Logout locale best-effort anche offline o con sessione già revocata.
    } finally {
      clearAccountState()
    }
  }

  async function changeAccountPassword(input: {
    currentPassword: string
    newPassword: string
    revokeOtherSessions?: boolean
    iterations?: number
  }): Promise<void> {
    const user = accountUser.value
    if (!user) throw new HttpAuthError()
    assertValidMasterPassword(input.newPassword)

    const currentDerived = await deriveAccountKeys(input.currentPassword, user.kdfSalt, user.kdfIterations)
    const newDerived = await deriveAccountKeys(
      input.newPassword,
      undefined,
      input.iterations ?? LOCAL_KDF_ITERATIONS,
    )

    let privBytes: Uint8Array<ArrayBuffer>
    try {
      privBytes = await decryptUserPrivateKey(user.encryptedPrivateKey, currentDerived.masterEncKey, user.username)
    } catch (err) {
      if (err instanceof AuthUnlockError) throw new HttpAuthError()
      throw err
    }
    const vaults = await runWithToken((token) => authApi.listVaults(token))
    const nextVaultDeks: Record<string, string> = {}
    const nextRamDeks = new Map<string, CryptoKey>()
    let nextEncryptedPrivateKey: string
    try {
      nextEncryptedPrivateKey = await encryptUserPrivateKey(privBytes, newDerived.masterEncKey, user.username)
      for (const v of vaults) {
        const extractableDek = await unwrapMemberVaultDek(
          {
            vaultId: v.id,
            wrappedDek: v.wrappedDek,
            masterEncKey: currentDerived.masterEncKey,
            privateKeyPkcs8: privBytes,
          },
          { extractable: true },
        )
        // Solo le buste cifrate con `masterEncKey` dipendono dalla password: le altre restano come sono.
        const keepsEnvelope = isSelfWrappedDek(v.wrappedDek) || isEcdhWrappedDek(v.wrappedDek)
        nextVaultDeks[v.id] = keepsEnvelope
          ? v.wrappedDek
          : await wrapVaultDek(extractableDek, newDerived.masterEncKey)
        nextRamDeks.set(
          v.id,
          await unwrapMemberVaultDek(
            {
              vaultId: v.id,
              wrappedDek: nextVaultDeks[v.id]!,
              masterEncKey: newDerived.masterEncKey,
              privateKeyPkcs8: privBytes,
            },
            { extractable: true },
          ),
        )
      }
    } finally {
      privBytes.fill(0)
    }

    await runWithToken((token) =>
      authApi.changePassword(token, {
        currentAuthKey: currentDerived.authKey,
        newAuthKey: newDerived.authKey,
        newKdfSalt: newDerived.salt,
        newKdfIterations: newDerived.iterations,
        encryptedPrivateKey: nextEncryptedPrivateKey,
        vaultDeks: nextVaultDeks,
        revokeOtherSessions: input.revokeOtherSessions,
      }),
    )

    setMasterEncKey(newDerived.masterEncKey)
    vaultDeks.clear()
    vaultKeyVersions.clear()
    for (const [id, dek] of nextRamDeks) vaultDeks.set(id, dek)
    for (const v of vaults) vaultKeyVersions.set(v.id, v.keyVersion)
    accountUser.value = {
      ...user,
      kdfSalt: newDerived.salt,
      kdfIterations: newDerived.iterations,
      encryptedPrivateKey: nextEncryptedPrivateKey,
    }
    accountVaults.value = vaults.map((v) => ({ ...v, wrappedDek: nextVaultDeks[v.id] ?? v.wrappedDek }))
  }

  async function recoverAccount(input: {
    username: string
    resetToken: string
    recoveryKey: string
    newPassword: string
    deviceName?: string
    iterations?: number
  }): Promise<{ session: AuthSessionPayload; vaultDeks: Map<string, CryptoKey> }> {
    const cleanUsername = normalizeUsername(input.username)
    if (!cleanUsername) throw new Error('invalid username')
    assertValidMasterPassword(input.newPassword)

    const blob = await authApi.getRecoveryBlob(cleanUsername, input.resetToken.trim())
    const decrypted = await decryptRecoveryBundle(blob.encryptedRecoveryBlob, input.recoveryKey)
    const newDerived = await deriveAccountKeys(
      input.newPassword,
      undefined,
      input.iterations ?? LOCAL_KDF_ITERATIONS,
    )

    const personalVault = blob.vaults.find((v) => v.kind === 'personal') ?? blob.vaults[0]
    if (!personalVault) throw new Error('missing personal vault in recovery payload')

    let nextEncryptedPrivateKey: string
    let nextEncryptedRecoveryBlob: string
    const nextVaultDeks: Record<string, string> = {}
    try {
      const extractableDek = await importVaultDekRaw(decrypted.personalVaultDekRaw, true)
      nextEncryptedPrivateKey = await encryptUserPrivateKey(
        decrypted.privateKeyPkcs8,
        newDerived.masterEncKey,
        cleanUsername,
      )
      nextVaultDeks[personalVault.id] = await wrapVaultDek(extractableDek, newDerived.masterEncKey)
      // Gli archivi condivisi non dipendono dalla password: il server vuole comunque la DEK di tutti.
      for (const v of blob.vaults) {
        if (v.id !== personalVault.id) nextVaultDeks[v.id] = v.wrappedDek
      }
      nextEncryptedRecoveryBlob = await encryptRecoveryBundle(
        { privateKeyPkcs8: decrypted.privateKeyPkcs8, personalVaultDek: extractableDek },
        input.recoveryKey,
      )
    } finally {
      decrypted.privateKeyPkcs8.fill(0)
    }

    const deviceId = await getOrCreateDeviceId()
    const session = await authApi.recover({
      username: cleanUsername,
      resetToken: input.resetToken.trim(),
      newAuthKey: newDerived.authKey,
      newKdfSalt: newDerived.salt,
      newKdfIterations: newDerived.iterations,
      encryptedPrivateKey: nextEncryptedPrivateKey,
      vaultDeks: nextVaultDeks,
      encryptedRecoveryBlob: nextEncryptedRecoveryBlob,
      deviceId,
      deviceName: (input.deviceName ?? defaultDeviceName()).trim().slice(0, 120) || 'Pocketly Web',
    })

    setMasterEncKey(newDerived.masterEncKey)
    await unlockVaultDeksFromList(session.vaults, session.user, newDerived.masterEncKey, {
      reset: true,
      ignoreFailures: true,
    })
    applySessionPayload(session)
    serverAuthMode.value = 'accounts'
    return { session, vaultDeks: new Map(vaultDeks) }
  }

  /**
   * Ripristina in RAM `masterEncKey` e le `vaultDEK` mancanti dopo un reload pagina
   * verificando la Master Password dell'utente correntemente autenticato.
   */
  async function unlockMasterKey(masterPassword: string): Promise<void> {
    const user = accountUser.value
    if (!user || !masterPassword) throw new HttpAuthError()
    const derived = await deriveAccountKeys(masterPassword, user.kdfSalt, user.kdfIterations)
    let privBytes: Uint8Array
    try {
      privBytes = await decryptUserPrivateKey(user.encryptedPrivateKey, derived.masterEncKey, user.username)
    } catch (err) {
      if (err instanceof AuthUnlockError) throw new HttpAuthError()
      throw err
    }
    privBytes.fill(0)
    setMasterEncKey(derived.masterEncKey)
    await unlockVaultDeksFromList(accountVaults.value, user, derived.masterEncKey, { ignoreFailures: true })
    const currentId = activeVaultId.value
    const currentVault = currentId ? accountVaults.value.find((v) => v.id === currentId) : null
    const currentDek = currentId ? vaultDeks.get(currentId) : null
    if (currentVault && currentDek && finance.ready && finance.activeVaultId === currentVault.id) {
      try {
        if (!sync.enabled && sync.available) {
          await sync.connectAccountVault(currentVault.id, currentDek, currentVault.keyVersion)
        } else if (sync.enabled && sync.status === 'error') {
          await sync.syncNow()
        }
      } catch {
        // Non blocca lo sblocco locale offline se la rete non risponde.
      }
    }
  }

  function getVaultDek(vaultId: string): CryptoKey | null {
    return vaultDeks.get(vaultId) ?? null
  }

  function setActiveVault(vaultId: string): void {
    if (accountVaults.value.some((v) => v.id === vaultId)) {
      activeVaultId.value = vaultId
    }
  }

  const listSessions = (): Promise<DeviceSessionInfo[]> => runWithToken((token) => authApi.listSessions(token))
  const revokeSession = async (sessionId: string): Promise<void> => {
    await runWithToken((token) => authApi.revokeSession(token, sessionId))
    if (sessionId === accountSessionId.value) {
      clearAccountState()
    }
  }
  const listInvites = (): Promise<InviteInfo[]> => runWithToken((token) => authApi.listInvites(token))
  const createInvite = (options?: { role?: 'admin' | 'member'; ttlHours?: number }): Promise<CreatedInvite> =>
    runWithToken((token) => authApi.createInvite(token, options))
  const revokeInvite = (inviteId: string): Promise<void> =>
    runWithToken((token) => authApi.revokeInvite(token, inviteId))
  const createPasswordReset = (targetUsername: string, ttlHours?: number): Promise<PasswordResetTokenInfo> =>
    runWithToken((token) => authApi.createPasswordReset(token, targetUsername, ttlHours))

  async function createSharedVault(name: string): Promise<VaultMembership> {
    if (!accountUser.value) throw new HttpAuthError()
    if (!masterEncKey) throw new MasterKeyLockedError()
    const extractableDek = await generateVaultDek(true)
    // L'id lo sceglie il client perché la busta «self» è legata all'archivio.
    const id = crypto.randomUUID()
    const created = await withOwnPrivateKey(async (privateKeyPkcs8) => {
      const wrappedDek = await wrapVaultDekForSelf(extractableDek, privateKeyPkcs8, id)
      return runWithToken((token) => authApi.createVault(token, { id, name, kind: 'shared', wrappedDek }))
    })
    vaultDeks.set(created.id, extractableDek)
    vaultKeyVersions.set(created.id, created.keyVersion)
    accountVaults.value = [...accountVaults.value, created]
    await persistVaultMeta(accountVaults.value, activeVaultId.value)
    return created
  }

  async function refreshVaults(): Promise<VaultMembership[]> {
    const vaults = await runWithToken((token) => authApi.listVaults(token))
    accountVaults.value = vaults
    if (!activeVaultId.value || !vaults.some((v) => v.id === activeVaultId.value)) {
      const personal = vaults.find((v) => v.kind === 'personal')
      activeVaultId.value = personal?.id ?? vaults[0]?.id ?? null
    }
    await persistVaultMeta(vaults, activeVaultId.value)
    if (masterEncKey && accountUser.value) {
      await unlockVaultDeksFromList(vaults, accountUser.value, masterEncKey, { ignoreFailures: true })
    }
    return vaults
  }

  async function getShareFingerprintForUser(targetUsername: string): Promise<{
    userId: string
    username: string
    publicKey: string
    fingerprint: string
  }> {
    const clean = normalizeUsername(targetUsername)
    if (!clean) throw new Error('invalid username')
    const info = await runWithToken((token) => authApi.getUserPublicKey(token, clean))
    const fingerprint = await computeSafetyFingerprint(info.publicKey)
    return { ...info, fingerprint }
  }

  const listVaultMembers = (vaultId: string): Promise<VaultMembersResponse> =>
    runWithToken((token) => authApi.listVaultMembers(token, vaultId))

  async function readKeyPins(): Promise<Record<string, string>> {
    const stored = await get<unknown>(VAULT_KEY_PINS_KEY)
    return typeof stored === 'object' && stored !== null ? { ...(stored as Record<string, string>) } : {}
  }

  /** Controlla le chiavi che il server dà per i membri prima di cifrare per loro. Restituisce le impronte. */
  async function checkMemberKeys(
    members: Array<{ userId: string; username: string; publicKey: string }>,
    confirmed: Record<string, string>,
  ): Promise<Record<string, string>> {
    const pins = await readKeyPins()
    const unverified: MemberKey[] = []
    for (const m of members) {
      const fingerprint = await computeSafetyFingerprint(m.publicKey)
      if (pins[m.userId] && pins[m.userId] !== fingerprint) throw new MemberKeyChangedError(m.username)
      if (!pins[m.userId] && confirmed[m.userId] !== fingerprint) {
        unverified.push({ userId: m.userId, username: m.username, fingerprint })
      }
      pins[m.userId] = fingerprint
    }
    if (unverified.length) throw new UnverifiedMemberKeysError(unverified)
    return pins
  }

  /** `recipient` è quello mostrato e confermato (`getShareFingerprintForUser`): la chiave non si richiede di nuovo. */
  async function inviteUserToVault(
    vaultId: string,
    recipient: { userId: string; username: string; publicKey: string; fingerprint: string },
  ): Promise<{ invite: CreatedVaultInvite; recipientFingerprint: string }> {
    const user = accountUser.value
    if (!user) throw new HttpAuthError()
    if (!masterEncKey) throw new MasterKeyLockedError()
    const vault = accountVaults.value.find((v) => v.id === vaultId)
    if (!vault || vault.kind !== 'shared' || vault.role !== 'owner') {
      throw new Error('owner shared vault membership required')
    }
    const extractableDek = await unwrapMemberVaultDek(
      {
        vaultId: vault.id,
        wrappedDek: vault.wrappedDek,
        masterEncKey,
        encryptedPrivateKey: user.encryptedPrivateKey,
        username: user.username,
      },
      { extractable: true },
    )
    const { ephemeralPub, wrappedDek } = await wrapVaultDekForRecipient(extractableDek, recipient.publicKey, vaultId)
    const invite = await runWithToken((token) =>
      authApi.inviteToVault(token, vaultId, {
        username: recipient.username,
        ephemeralPub,
        wrappedDek,
        keyVersion: vault.keyVersion,
      }),
    )
    await set(VAULT_KEY_PINS_KEY, { ...(await readKeyPins()), [recipient.userId]: recipient.fingerprint })
    return { invite, recipientFingerprint: recipient.fingerprint }
  }

  const listPendingVaultInvites = (): Promise<ReceivedVaultInvite[]> =>
    runWithToken((token) => authApi.listReceivedVaultInvites(token))

  async function acceptVaultInvite(invite: ReceivedVaultInvite): Promise<VaultMembership> {
    const user = accountUser.value
    if (!user) throw new HttpAuthError()
    if (!masterEncKey) throw new MasterKeyLockedError()
    const { sharedDek, rewrappedForMe } = await withOwnPrivateKey(async (privateKeyPkcs8) => {
      const privKey = await importUserPrivateKey(privateKeyPkcs8, false)
      const dek = await unwrapVaultDekFromSender(
        invite.wrappedDek,
        invite.ephemeralPub,
        privKey,
        invite.vaultId,
        { extractable: true },
      )
      return { sharedDek: dek, rewrappedForMe: await wrapVaultDekForSelf(dek, privateKeyPkcs8, invite.vaultId) }
    })

    const accepted = await runWithToken((token) =>
      authApi.acceptVaultInvite(token, invite.vaultId, invite.id, { wrappedDek: rewrappedForMe }),
    )
    vaultDeks.set(accepted.id, sharedDek)
    vaultKeyVersions.set(accepted.id, accepted.keyVersion)
    accountVaults.value = [...accountVaults.value.filter((v) => v.id !== accepted.id), accepted]
    await persistVaultMeta(accountVaults.value, activeVaultId.value)
    return accepted
  }

  const declineVaultInvite = (vaultId: string, inviteId: string): Promise<void> =>
    runWithToken((token) => authApi.declineVaultInvite(token, vaultId, inviteId))

  const revokeVaultInvite = (vaultId: string, inviteId: string): Promise<void> =>
    runWithToken((token) => authApi.revokeVaultInvite(token, vaultId, inviteId))

  /** La `vaultDEK` in uso sul server, riaprendo l'elenco se quella in RAM è di una rotazione precedente. */
  async function requireVaultDek(vaultId: string, keyVersion: number): Promise<CryptoKey> {
    if (vaultKeyVersions.get(vaultId) !== keyVersion) await refreshVaults()
    const dek = vaultDeks.get(vaultId)
    if (!dek || vaultKeyVersions.get(vaultId) !== keyVersion) throw new MasterKeyLockedError()
    return dek
  }

  /** I dati del vault sul server, ricifrati con la nuova chiave. `undefined` se il server non ne ha. */
  async function resealVaultSnapshot(vaultId: string, keyVersion: number, nextDek: CryptoKey) {
    const current = await createVaultSyncApi(vaultId, authenticatedCall).pull(null)
    if (!current.changed || !current.payload) return undefined
    if (!isEncryptedBackupV2(current.payload)) throw new AuthCryptoFormatError('unexpected vault payload')
    const plain = await decryptWithVaultDek(current.payload, await requireVaultDek(vaultId, keyVersion), vaultId)
    const payload = await encryptWithVaultDek(plain, nextDek, vaultId, { keyVersion: keyVersion + 1, compress: true })
    return { baseVersion: current.version, payload }
  }

  async function removeMemberAndRotateVaultKey(
    vaultId: string,
    targetUserId: string,
    /** Impronte confermate ora dall'utente, per i membri mai verificati su questo dispositivo. */
    confirmedFingerprints: Record<string, string> = {},
  ): Promise<RemoveVaultMemberResult> {
    const user = accountUser.value
    if (!user) throw new HttpAuthError()
    if (!masterEncKey) throw new MasterKeyLockedError()
    const nextDekExtractable = await generateVaultDek(true)
    let result: RemoveVaultMemberResult
    for (let attempt = 1; ; attempt++) {
      const membersInfo = await listVaultMembers(vaultId)
      if (membersInfo.vault.kind !== 'shared') {
        throw new Error('cannot rotate personal vault')
      }
      const remainingMembers = membersInfo.members.filter((m) => m.userId !== targetUserId)
      const pins = await checkMemberKeys(
        remainingMembers.filter((m) => m.userId !== user.id),
        confirmedFingerprints,
      )
      await set(VAULT_KEY_PINS_KEY, pins)
      const memberDeks: Record<string, string> = {}
      for (const member of remainingMembers) {
        if (member.userId === user.id) {
          memberDeks[member.userId] = await withOwnPrivateKey((pkcs8) =>
            wrapVaultDekForSelf(nextDekExtractable, pkcs8, vaultId),
          )
        } else {
          const { ephemeralPub, wrappedDek } = await wrapVaultDekForRecipient(
            nextDekExtractable,
            member.publicKey,
            vaultId,
          )
          memberDeks[member.userId] = encodeEcdhWrappedDek(ephemeralPub, wrappedDek)
        }
      }

      const snapshot = await resealVaultSnapshot(vaultId, membersInfo.vault.keyVersion, nextDekExtractable)
      try {
        result = await runWithToken((token) =>
          authApi.removeVaultMember(token, vaultId, targetUserId, {
            expectedKeyVersion: membersInfo.vault.keyVersion,
            memberDeks,
            snapshot,
          }),
        )
        break
      } catch (err) {
        // Qualcuno ha scritto nel frattempo: si riscaricano i dati e si ricifrano.
        if (!(err instanceof HttpApiError && err.code === 'sync_conflict') || attempt >= 3) throw err
      }
    }
    const newRamDek = nextDekExtractable
    vaultDeks.set(vaultId, newRamDek)
    vaultKeyVersions.set(vaultId, result.keyVersion)
    accountVaults.value = accountVaults.value.map((v) =>
      v.id === vaultId ? { ...v, keyVersion: result.keyVersion, wrappedDek: result.wrappedDek } : v,
    )
    await persistVaultMeta(accountVaults.value, activeVaultId.value)
    if (sync.activeVaultId === vaultId) {
      await sync.updateAccountVaultKey(vaultId, newRamDek, result.keyVersion)
      await sync.syncNow()
    }
    return result
  }

  return {
    ready,
    locked,
    pinDestroyed,
    pendingNavigateUrl,
    localLockEnabled,
    username,
    hasPin,
    hasBiometric,
    pinFailedAttempts,
    pinAttemptsRemaining,
    autoLockMinutes,
    biometricEnvironment,
    canUnlockWithBiometric,
    accountUser,
    accountVaults,
    activeVaultId,
    activeVault,
    accountSessionId,
    serverAuthMode,
    accountSessionExpired,
    hasAccessToken,
    hasMasterKey,
    isAuthenticated,
    isAdmin,
    authenticatedCall,
    init,
    startUnlockedSession,
    unlockWithPassphrase,
    unlockWithPin,
    unlockWithBiometric,
    lock,
    dispose,
    queueNavigation,
    handlePushNavigate,
    flushPendingNavigation,
    enableLocalLock,
    disableLocalLock,
    setAutoLockMinutes,
    changePassphrase,
    setPin,
    removePin,
    enableBiometric,
    removeBiometric,
    checkServerAuthMode,
    refreshSession,
    registerAccount,
    loginAccount,
    logoutAccount,
    changeAccountPassword,
    recoverAccount,
    unlockMasterKey,
    getVaultDek,
    setActiveVault,
    switchVault,
    leaveAccountSession,
    listSessions,
    revokeSession,
    listInvites,
    createInvite,
    revokeInvite,
    createPasswordReset,
    createSharedVault,
    refreshVaults,
    getShareFingerprintForUser,
    listVaultMembers,
    inviteUserToVault,
    listPendingVaultInvites,
    acceptVaultInvite,
    declineVaultInvite,
    revokeVaultInvite,
    removeMemberAndRotateVaultKey,
  }
})
