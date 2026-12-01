import { del, get, set } from 'idb-keyval'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { i18n } from '@/i18n'
import {
  AuthUnlockError,
  checkWebAuthnPrfEnvironment,
  createWebAuthnPrfWrapper,
  evaluateWebAuthnPrf,
  generateLocalDataKey,
  InvalidPinError,
  isValidPin,
  MAX_PIN_ATTEMPTS,
  toNonExtractableLocalDataKey,
  unwrapKeyWithPassphrase,
  unwrapKeyWithPin,
  unwrapKeyWithPrfOutput,
  WebAuthnPrfUnavailableError,
  wrapKeyWithPassphrase,
  wrapKeyWithPin,
  type Pbkdf2KeyWrapper,
  type WebAuthnPrfEnvInput,
  type WebAuthnPrfKeyWrapper,
} from '@/services/authCrypto'
import {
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

  async function persistConfig(next: AuthLocalConfig): Promise<void> {
    const clean = clonePlain(next)
    config.value = clean
    await set(AUTH_LOCAL_CONFIG_KEY, clean)
  }

  async function startUnlockedSession(locale: string = i18n.global.locale.value): Promise<void> {
    await finance.init(locale)
    if (finance.loadError) return
    await Promise.all([backup.init(), sync.init(), notifications.init()])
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

  function handlePushNavigate(url: string, navigate: (path: string) => void | Promise<unknown>): void {
    if (!isSafeAppPath(url)) return
    if (!ready.value || locked.value) {
      pendingNavigateUrl.value = url
      return
    }
    void navigate(url)
  }

  function flushPendingNavigation(navigate: (path: string) => void | Promise<unknown>): boolean {
    if (!ready.value || locked.value || !pendingNavigateUrl.value) return false
    const target = pendingNavigateUrl.value
    pendingNavigateUrl.value = null
    void navigate(target)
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

    await migrateLocalStorageToEncrypted(sessionKey, [[AUTH_LOCAL_CONFIG_KEY, clonePlain(nextConfig)]])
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
    await migrateLocalStorageToPlaintext(key)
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
  }
})
