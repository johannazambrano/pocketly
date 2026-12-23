<script setup lang="ts">
/**
 * Sezione Impostazioni -> Sicurezza (`/impostazioni/sicurezza`, PKT-25.3).
 * Permette di attivare/disattivare il blocco locale con cifratura at-rest di IndexedDB,
 * configurare il timeout di auto-lock, gestire PIN locale e biometria WebAuthn PRF
 * (con nota chiara sulla degradazione su host IP Proxmox) e cambiare la passphrase.
 */
import { computed, onBeforeUnmount, ref, useId } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AuthUnlockError,
  CryptoUnavailableError,
  InvalidPinError,
  MIN_PIN_LENGTH,
  WebAuthnPrfUnavailableError,
  isCryptoAvailable,
  isValidPin,
} from '@/services/authCrypto'
import { MIN_PASSWORD_LENGTH } from '@/services/backupCrypto'
import {
  AUTO_LOCK_OPTIONS,
  DEFAULT_AUTO_LOCK_MINUTES,
  type AutoLockMinutes,
  useAuthStore,
} from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import AccountManageSection from './AccountManageSection.vue'

const { t } = useI18n()
const auth = useAuthStore()
const ui = useUiStore()

const cryptoAvailable = isCryptoAvailable()
const busy = ref(false)

// --- Form attivazione blocco locale ----------------------------------------

const enablePassphrase = ref('')
const enableConfirm = ref('')
const showEnablePassphrase = ref(false)
const enablePin = ref('')
const enableAutoLock = ref<AutoLockMinutes>(DEFAULT_AUTO_LOCK_MINUTES)
const enableError = ref('')
const enableMasterPassword = ref('')
/** Con un account il blocco deve cifrare le chiavi dei vault: senza Master Password in memoria va richiesta. */
const needsMasterPassword = computed(() => auth.accountVaults.length > 0 && !auth.hasMasterKey)
const enableErrorId = useId()

// --- Pannello biometria WebAuthn PRF ---------------------------------------

const bioFormOpen = ref(false)
const bioPassphrase = ref('')
const showBioPassphrase = ref(false)
const bioError = ref('')
const bioErrorId = useId()

// --- Pannello PIN locale ---------------------------------------------------

const pinFormOpen = ref(false)
const pinPassphrase = ref('')
const showPinPassphrase = ref(false)
const pinValue = ref('')
const pinError = ref('')
const pinErrorId = useId()

// --- Pannello cambia passphrase --------------------------------------------

const changeFormOpen = ref(false)
const currentPassphrase = ref('')
const nextPassphrase = ref('')
const nextPassphraseConfirm = ref('')
const showCurrentPassphrase = ref(false)
const showNextPassphrase = ref(false)
const changeError = ref('')
const changeErrorId = useId()

// --- Pannello disattiva blocco locale --------------------------------------

const disableFormOpen = ref(false)
const disablePassphrase = ref('')
const showDisablePassphrase = ref(false)
const disableError = ref('')
const disableErrorId = useId()

const biometricReasonMessage = computed(() => {
  const env = auth.biometricEnvironment
  if (env.supported) return ''
  if (env.reason === 'ip-host') return t('settings.security.biometricIpHost')
  if (env.reason === 'insecure-context') return t('settings.security.biometricInsecure')
  return t('settings.security.biometricUnsupported')
})

function autoLockLabel(minutes: AutoLockMinutes): string {
  if (minutes === 0) return t('settings.security.autoLockOptions.immediate')
  if (minutes === 1) return t('settings.security.autoLockOptions.m1')
  if (minutes === 5) return t('settings.security.autoLockOptions.m5')
  if (minutes === 15) return t('settings.security.autoLockOptions.m15')
  return t('settings.security.autoLockOptions.manual')
}

function sanitizeDigits(value: string): string {
  return value.replace(/\D+/g, '')
}

function onEnablePinInput(event: Event) {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  const cleaned = sanitizeDigits(target.value)
  enablePin.value = cleaned
  if (target.value !== cleaned) target.value = cleaned
  if (enableError.value) enableError.value = ''
}

function onManagePinInput(event: Event) {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  const cleaned = sanitizeDigits(target.value)
  pinValue.value = cleaned
  if (target.value !== cleaned) target.value = cleaned
  if (pinError.value) pinError.value = ''
}

function clearEnableForm() {
  enablePassphrase.value = ''
  enableConfirm.value = ''
  showEnablePassphrase.value = false
  enablePin.value = ''
  enableMasterPassword.value = ''
  enableError.value = ''
}

function clearBioForm() {
  bioFormOpen.value = false
  bioPassphrase.value = ''
  showBioPassphrase.value = false
  bioError.value = ''
}

function clearPinForm() {
  pinFormOpen.value = false
  pinPassphrase.value = ''
  showPinPassphrase.value = false
  pinValue.value = ''
  pinError.value = ''
}

function clearChangeForm() {
  changeFormOpen.value = false
  currentPassphrase.value = ''
  nextPassphrase.value = ''
  nextPassphraseConfirm.value = ''
  showCurrentPassphrase.value = false
  showNextPassphrase.value = false
  changeError.value = ''
}

function clearDisableForm() {
  disableFormOpen.value = false
  disablePassphrase.value = ''
  showDisablePassphrase.value = false
  disableError.value = ''
}

function clearAllSecrets() {
  clearEnableForm()
  clearBioForm()
  clearPinForm()
  clearChangeForm()
  clearDisableForm()
}

async function handleEnable() {
  if (busy.value) return
  enableError.value = ''

  if (enablePassphrase.value.length < MIN_PASSWORD_LENGTH) {
    enableError.value = t('settings.security.passphraseTooShort', { min: MIN_PASSWORD_LENGTH })
    return
  }
  if (enablePassphrase.value !== enableConfirm.value) {
    enableError.value = t('settings.security.passphraseMismatch')
    return
  }
  if (enablePin.value && !isValidPin(enablePin.value)) {
    enableError.value = t('settings.security.pinInvalid', { min: MIN_PIN_LENGTH })
    return
  }

  busy.value = true
  try {
    if (needsMasterPassword.value) {
      if (!auth.accountUser) await auth.refreshSession()
      try {
        await auth.unlockMasterKey(enableMasterPassword.value)
      } catch {
        enableError.value = t('settings.security.masterPasswordError')
        return
      }
    }
    await auth.enableLocalLock({
      passphrase: enablePassphrase.value,
      pin: enablePin.value || null,
      autoLockMinutes: enableAutoLock.value,
    })
    clearEnableForm()
    ui.toast(t('settings.security.enabledToast'))
  } catch (e) {
    if (e instanceof CryptoUnavailableError) enableError.value = t('settings.security.cryptoUnavailable')
    else if (e instanceof InvalidPinError) enableError.value = t('settings.security.pinInvalid', { min: MIN_PIN_LENGTH })
    else enableError.value = t('settings.security.enableError')
  } finally {
    busy.value = false
  }
}

async function handleAutoLockChange(minutes: AutoLockMinutes) {
  if (busy.value || auth.autoLockMinutes === minutes) return
  busy.value = true
  try {
    await auth.setAutoLockMinutes(minutes)
    ui.toast(t('settings.security.autoLockSaved'))
  } finally {
    busy.value = false
  }
}

async function handleLockNow() {
  if (busy.value) return
  clearAllSecrets()
  await auth.lock()
}

async function handleEnableBiometric() {
  if (busy.value) return
  bioError.value = ''
  if (!bioPassphrase.value) {
    bioError.value = t('settings.security.wrongCurrentPassphrase')
    return
  }

  busy.value = true
  try {
    await auth.enableBiometric(bioPassphrase.value)
    clearBioForm()
    ui.toast(t('settings.security.biometricEnabledToast'))
  } catch (e) {
    bioPassphrase.value = ''
    if (e instanceof AuthUnlockError) {
      bioError.value = t('settings.security.wrongCurrentPassphrase')
    } else if (e instanceof WebAuthnPrfUnavailableError) {
      if (e.reason === 'cancelled') bioError.value = t('settings.security.biometricCancelled')
      else if (e.reason === 'ip-host') bioError.value = t('settings.security.biometricIpHost')
      else if (e.reason === 'insecure-context') bioError.value = t('settings.security.biometricInsecure')
      else bioError.value = t('settings.security.biometricPrfUnsupported')
    } else if (e instanceof CryptoUnavailableError) {
      bioError.value = t('settings.security.cryptoUnavailable')
    } else {
      bioError.value = t('settings.security.biometricError')
    }
  } finally {
    busy.value = false
  }
}

async function handleRemoveBiometric() {
  if (busy.value) return
  const ok = await ui.confirm({
    title: t('settings.security.removeBiometricTitle'),
    message: t('settings.security.removeBiometricMessage'),
    confirmLabel: t('settings.security.removeBiometricConfirm'),
    danger: true,
  })
  if (!ok) return
  busy.value = true
  try {
    await auth.removeBiometric()
    clearBioForm()
    ui.toast(t('settings.security.biometricRemovedToast'))
  } finally {
    busy.value = false
  }
}

async function handleSavePin() {
  if (busy.value) return
  pinError.value = ''
  if (!pinPassphrase.value) {
    pinError.value = t('settings.security.wrongCurrentPassphrase')
    return
  }
  if (!isValidPin(pinValue.value)) {
    pinError.value = t('settings.security.pinInvalid', { min: MIN_PIN_LENGTH })
    return
  }

  busy.value = true
  try {
    await auth.setPin(pinPassphrase.value, pinValue.value)
    clearPinForm()
    ui.toast(t('settings.security.pinSavedToast'))
  } catch (e) {
    pinPassphrase.value = ''
    if (e instanceof InvalidPinError) pinError.value = t('settings.security.pinInvalid', { min: MIN_PIN_LENGTH })
    else if (e instanceof AuthUnlockError) pinError.value = t('settings.security.wrongCurrentPassphrase')
    else pinError.value = t('settings.security.pinError')
  } finally {
    busy.value = false
  }
}

async function handleRemovePin() {
  if (busy.value) return
  const ok = await ui.confirm({
    title: t('settings.security.removePinTitle'),
    message: t('settings.security.removePinMessage'),
    confirmLabel: t('settings.security.removePinConfirm'),
    danger: true,
  })
  if (!ok) return
  busy.value = true
  try {
    await auth.removePin()
    clearPinForm()
    ui.toast(t('settings.security.pinRemovedToast'))
  } finally {
    busy.value = false
  }
}

async function handleChangePassphrase() {
  if (busy.value) return
  changeError.value = ''
  if (!currentPassphrase.value) {
    changeError.value = t('settings.security.wrongCurrentPassphrase')
    return
  }
  if (nextPassphrase.value.length < MIN_PASSWORD_LENGTH) {
    changeError.value = t('settings.security.passphraseTooShort', { min: MIN_PASSWORD_LENGTH })
    return
  }
  if (nextPassphrase.value !== nextPassphraseConfirm.value) {
    changeError.value = t('settings.security.passphraseMismatch')
    return
  }

  busy.value = true
  try {
    await auth.changePassphrase(currentPassphrase.value, nextPassphrase.value)
    clearChangeForm()
    ui.toast(t('settings.security.passphraseChangedToast'))
  } catch (e) {
    currentPassphrase.value = ''
    if (e instanceof AuthUnlockError) changeError.value = t('settings.security.wrongCurrentPassphrase')
    else changeError.value = t('settings.security.changePassphraseError')
  } finally {
    busy.value = false
  }
}

async function handleDisableLock() {
  if (busy.value) return
  disableError.value = ''
  if (!disablePassphrase.value) {
    disableError.value = t('settings.security.wrongCurrentPassphrase')
    return
  }

  busy.value = true
  try {
    await auth.disableLocalLock(disablePassphrase.value)
    clearAllSecrets()
    ui.toast(t('settings.security.disabledToast'))
  } catch (e) {
    disablePassphrase.value = ''
    if (e instanceof AuthUnlockError) disableError.value = t('settings.security.wrongCurrentPassphrase')
    else disableError.value = t('settings.security.disableError')
  } finally {
    busy.value = false
  }
}

onBeforeUnmount(clearAllSecrets)
</script>

<template>
  <div class="space-y-4">
    <AccountManageSection />

    <!-- Stato disattivato: attivazione blocco locale e cifratura IndexedDB at-rest -->
    <template v-if="!auth.localLockEnabled">
      <div class="card space-y-4">
        <div class="space-y-1">
          <h3 class="text-sm font-semibold text-ink-2">
            <i class="fa-solid fa-shield-halved mr-1 text-accent-icon" aria-hidden="true"></i>
            {{ t('settings.security.title') }}
          </h3>
          <p class="text-xs text-ink-4">{{ t('settings.security.hint') }}</p>
        </div>

        <p v-if="!cryptoAvailable" class="rounded-lg bg-negative-soft p-2.5 text-xs text-negative-strong" role="alert">
          <i class="fa-solid fa-triangle-exclamation mr-1 text-negative" aria-hidden="true"></i>
          {{ t('settings.security.cryptoUnavailable') }}
        </p>

        <form method="post" novalidate class="space-y-4" @submit.prevent="handleEnable">
          <input
            type="text"
            name="username"
            autocomplete="username"
            :value="auth.username"
            readonly
            class="sr-only"
            tabindex="-1"
            aria-hidden="true"
          />

          <label class="block space-y-1">
            <span class="field-label block text-xs font-medium text-ink-3">
              {{ t('settings.security.passphraseLabel', { min: MIN_PASSWORD_LENGTH }) }}
            </span>
            <div class="relative">
              <input
                v-model="enablePassphrase"
                name="new-password"
                :type="showEnablePassphrase ? 'text' : 'password'"
                autocomplete="new-password"
                :placeholder="t('settings.security.passphrasePlaceholder')"
                class="field w-full border border-line-strong px-3 py-2 pr-11 text-sm text-ink"
                :aria-invalid="Boolean(enableError)"
                :aria-describedby="enableError ? enableErrorId : undefined"
                :disabled="busy || !cryptoAvailable"
                @input="enableError = ''"
              />
              <button
                type="button"
                class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
                :aria-label="showEnablePassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                :aria-pressed="showEnablePassphrase"
                :disabled="busy"
                @click="showEnablePassphrase = !showEnablePassphrase"
              >
                <i :class="showEnablePassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
              </button>
            </div>
          </label>

          <label class="block space-y-1">
            <span class="field-label block text-xs font-medium text-ink-3">
              {{ t('settings.security.passphraseRepeatLabel') }}
            </span>
            <input
              v-model="enableConfirm"
              name="confirm-password"
              :type="showEnablePassphrase ? 'text' : 'password'"
              autocomplete="new-password"
              class="field w-full border border-line-strong px-3 py-2 text-sm text-ink"
              :aria-invalid="Boolean(enableError)"
              :aria-describedby="enableError ? enableErrorId : undefined"
              :disabled="busy || !cryptoAvailable"
              @input="enableError = ''"
            />
          </label>

          <label class="block space-y-1">
            <span class="field-label block text-xs font-medium text-ink-3">
              {{ t('settings.security.setupPinLabel', { min: MIN_PIN_LENGTH }) }}
            </span>
            <input
              :value="enablePin"
              name="setup-local-pin"
              type="text"
              inputmode="numeric"
              pattern="[0-9]*"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              data-1p-ignore
              data-bwignore="true"
              data-lpignore="true"
              :placeholder="t('settings.security.setupPinPlaceholder')"
              class="field pin-masked w-full border border-line-strong px-3 py-2 text-sm text-ink tabular-nums"
              :disabled="busy || !cryptoAvailable"
              @input="onEnablePinInput"
            />
            <span class="block text-xs text-ink-4">{{ t('settings.security.pinSecurityNote') }}</span>
          </label>

          <div class="space-y-1.5">
            <p id="setup-autolock-label" class="text-xs font-medium text-ink-3">
              {{ t('settings.security.autoLockLabel') }}
            </p>
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-3" role="group" aria-labelledby="setup-autolock-label">
              <button
                v-for="opt in AUTO_LOCK_OPTIONS"
                :key="String(opt)"
                type="button"
                class="min-h-10 rounded-lg border px-3 text-xs font-medium transition"
                :class="
                  enableAutoLock === opt
                    ? 'border-accent-icon bg-accent-soft text-accent'
                    : 'border-line-strong text-ink-3 hover:bg-surface-2'
                "
                :aria-pressed="enableAutoLock === opt"
                :disabled="busy || !cryptoAvailable"
                @click="enableAutoLock = opt"
              >
                {{ autoLockLabel(opt) }}
              </button>
            </div>
          </div>

          <label v-if="needsMasterPassword" class="block space-y-1">
            <span class="field-label block text-xs font-medium text-ink-3">
              {{ t('settings.security.masterPasswordLabel') }}
            </span>
            <input
              v-model="enableMasterPassword"
              name="current-password"
              type="password"
              autocomplete="current-password"
              class="field w-full border border-line-strong px-3 py-2 text-sm text-ink"
              :disabled="busy || !cryptoAvailable"
              @input="enableError = ''"
            />
          </label>

          <p class="rounded-lg border border-caution-line bg-caution-soft p-2.5 text-xs text-caution-strong">
            <i class="fa-solid fa-circle-info mr-1 text-caution-icon" aria-hidden="true"></i>
            {{ t('settings.security.passphraseRecoveryWarning') }}
          </p>

          <p v-if="enableError" :id="enableErrorId" role="alert" class="text-xs font-medium text-negative">
            {{ enableError }}
          </p>

          <button type="submit" class="btn-primary w-full" :disabled="busy || !cryptoAvailable">
            {{ busy ? t('settings.security.enabling') : t('settings.security.enableButton') }}
          </button>
        </form>
      </div>
    </template>

    <!-- Stato attivo: stato blocco, auto-lock, biometria/PIN, cambio passphrase e disattivazione -->
    <template v-else>
      <div class="card space-y-4">
        <div class="space-y-1">
          <h3 class="text-sm font-semibold text-ink-2">
            <i class="fa-solid fa-shield-halved mr-1 text-accent-icon" aria-hidden="true"></i>
            {{ t('settings.security.title') }}
          </h3>
          <p class="text-xs font-medium text-accent">
            <i class="fa-solid fa-check mr-1" aria-hidden="true"></i>
            {{ t('settings.security.activeSummary') }}
          </p>
          <p class="text-xs text-ink-4">{{ t('settings.security.privacyScreenHint') }}</p>
        </div>

        <div class="space-y-1.5 border-t border-line-soft pt-3">
          <p id="active-autolock-label" class="text-xs font-medium text-ink-3">
            <i class="fa-solid fa-clock mr-1 text-ink-4" aria-hidden="true"></i>
            {{ t('settings.security.autoLockLabel') }}
          </p>
          <div class="grid grid-cols-2 gap-2 sm:grid-cols-3" role="group" aria-labelledby="active-autolock-label">
            <button
              v-for="opt in AUTO_LOCK_OPTIONS"
              :key="String(opt)"
              type="button"
              class="min-h-10 rounded-lg border px-3 text-xs font-medium transition"
              :class="
                auth.autoLockMinutes === opt
                  ? 'border-accent-icon bg-accent-soft text-accent'
                  : 'border-line-strong text-ink-3 hover:bg-surface-2'
              "
              :aria-pressed="auth.autoLockMinutes === opt"
              :disabled="busy"
              @click="handleAutoLockChange(opt)"
            >
              {{ autoLockLabel(opt) }}
            </button>
          </div>
        </div>

        <button type="button" class="btn-primary w-full gap-2" :disabled="busy" @click="handleLockNow">
          <i class="fa-solid fa-lock" aria-hidden="true"></i>
          <span>{{ t('settings.security.lockNow') }}</span>
        </button>
      </div>

      <!-- Metodi di sblocco rapido: Biometria WebAuthn PRF e PIN locale -->
      <div class="card space-y-4">
        <h3 class="text-sm font-semibold text-ink-2">
          <i class="fa-solid fa-fingerprint mr-1 text-accent-icon" aria-hidden="true"></i>
          {{ t('settings.security.quickMethodsTitle') }}
        </h3>

        <!-- Biometria WebAuthn PRF -->
        <div class="space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div>
              <p class="text-sm font-medium text-ink">{{ t('settings.security.biometricTitle') }}</p>
              <p class="text-xs text-ink-4">{{ t('settings.security.biometricHint') }}</p>
            </div>
            <span
              v-if="auth.canUnlockWithBiometric"
              class="shrink-0 rounded-full bg-accent-soft px-2.5 py-0.5 text-xs font-medium text-accent"
            >
              {{ t('settings.security.methodActiveBadge') }}
            </span>
          </div>

          <p
            v-if="!auth.biometricEnvironment.supported"
            class="rounded-lg border border-caution-line bg-caution-soft p-2.5 text-xs text-caution-strong"
          >
            <i class="fa-solid fa-circle-info mr-1 text-caution-icon" aria-hidden="true"></i>
            {{ biometricReasonMessage }}
          </p>

          <div v-if="auth.hasBiometric" class="flex flex-wrap gap-2">
            <button
              type="button"
              class="min-h-10 flex-1 rounded-lg border border-negative-line bg-negative-soft px-3 py-2 text-xs font-medium text-negative-strong hover:bg-negative-soft-2"
              :disabled="busy"
              @click="handleRemoveBiometric"
            >
              {{ t('settings.security.removeBiometric') }}
            </button>
          </div>

          <template v-else-if="auth.biometricEnvironment.supported">
            <button
              v-if="!bioFormOpen"
              type="button"
              class="min-h-10 w-full rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-ink-2 hover:bg-surface-2"
              :disabled="busy"
              @click="bioFormOpen = true"
            >
              {{ t('settings.security.enableBiometric') }}
            </button>

            <form
              v-else
              method="post"
              novalidate
              class="space-y-3 rounded-lg border border-line bg-surface-2 p-3"
              @submit.prevent="handleEnableBiometric"
            >
              <input
                type="text"
                name="username"
                autocomplete="username"
                :value="auth.username"
                readonly
                class="sr-only"
                tabindex="-1"
                aria-hidden="true"
              />
              <label class="block space-y-1">
                <span class="field-label block text-xs font-medium text-ink-3">
                  {{ t('settings.security.confirmCurrentPassphrase') }}
                </span>
                <div class="relative">
                  <input
                    v-model="bioPassphrase"
                    name="password"
                    :type="showBioPassphrase ? 'text' : 'password'"
                    autocomplete="current-password"
                    class="field w-full border border-line-strong px-3 py-2 pr-11 text-sm text-ink"
                    :aria-invalid="Boolean(bioError)"
                    :aria-describedby="bioError ? bioErrorId : undefined"
                    :disabled="busy"
                    @input="bioError = ''"
                  />
                  <button
                    type="button"
                    class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
                    :aria-label="showBioPassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                    :aria-pressed="showBioPassphrase"
                    :disabled="busy"
                    @click="showBioPassphrase = !showBioPassphrase"
                  >
                    <i :class="showBioPassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
                  </button>
                </div>
              </label>

              <p v-if="bioError" :id="bioErrorId" role="alert" class="text-xs font-medium text-negative">
                {{ bioError }}
              </p>

              <div class="flex gap-2">
                <button
                  type="button"
                  class="min-h-9 flex-1 rounded-lg border border-line-strong px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-3"
                  :disabled="busy"
                  @click="clearBioForm"
                >
                  {{ t('common.cancel') }}
                </button>
                <button type="submit" class="btn-primary flex-1 text-xs" :disabled="busy">
                  {{ t('settings.security.confirmBiometricSetup') }}
                </button>
              </div>
            </form>
          </template>
        </div>

        <!-- PIN locale -->
        <div class="space-y-2.5 border-t border-line-soft pt-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <p class="text-sm font-medium text-ink">{{ t('settings.security.pinTitle') }}</p>
              <p class="text-xs text-ink-4">{{ t('settings.security.pinSecurityNote') }}</p>
            </div>
            <span
              v-if="auth.hasPin"
              class="shrink-0 rounded-full bg-accent-soft px-2.5 py-0.5 text-xs font-medium text-accent"
            >
              {{ t('settings.security.methodActiveBadge') }}
            </span>
          </div>

          <div v-if="!pinFormOpen" class="flex flex-wrap gap-2">
            <button
              type="button"
              class="min-h-10 flex-1 rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-ink-2 hover:bg-surface-2"
              :disabled="busy"
              @click="pinFormOpen = true"
            >
              {{ auth.hasPin ? t('settings.security.changePin') : t('settings.security.addPin') }}
            </button>
            <button
              v-if="auth.hasPin"
              type="button"
              class="min-h-10 flex-1 rounded-lg border border-negative-line bg-negative-soft px-3 py-2 text-xs font-medium text-negative-strong hover:bg-negative-soft-2"
              :disabled="busy"
              @click="handleRemovePin"
            >
              {{ t('settings.security.removePin') }}
            </button>
          </div>

          <form
            v-else
            autocomplete="off"
            novalidate
            class="space-y-3 rounded-lg border border-line bg-surface-2 p-3"
            @submit.prevent="handleSavePin"
          >
            <input
              type="text"
              name="username"
              autocomplete="username"
              :value="auth.username"
              readonly
              class="sr-only"
              tabindex="-1"
              aria-hidden="true"
            />
            <label class="block space-y-1">
              <span class="field-label block text-xs font-medium text-ink-3">
                {{ t('settings.security.confirmCurrentPassphrase') }}
              </span>
              <div class="relative">
                <input
                  v-model="pinPassphrase"
                  name="password"
                  :type="showPinPassphrase ? 'text' : 'password'"
                  autocomplete="current-password"
                  class="field w-full border border-line-strong px-3 py-2 pr-11 text-sm text-ink"
                  :aria-invalid="Boolean(pinError)"
                  :aria-describedby="pinError ? pinErrorId : undefined"
                  :disabled="busy"
                  @input="pinError = ''"
                />
                <button
                  type="button"
                  class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
                  :aria-label="showPinPassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                  :aria-pressed="showPinPassphrase"
                  :disabled="busy"
                  @click="showPinPassphrase = !showPinPassphrase"
                >
                  <i :class="showPinPassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
                </button>
              </div>
            </label>

            <label class="block space-y-1">
              <span class="field-label block text-xs font-medium text-ink-3">
                {{ t('settings.security.newPinLabel', { min: MIN_PIN_LENGTH }) }}
              </span>
              <input
                :value="pinValue"
                name="manage-local-pin"
                type="text"
                inputmode="numeric"
                pattern="[0-9]*"
                autocomplete="off"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                data-1p-ignore
                data-bwignore="true"
                data-lpignore="true"
                class="field pin-masked w-full border border-line-strong px-3 py-2 text-sm text-ink tabular-nums"
                :aria-invalid="Boolean(pinError)"
                :aria-describedby="pinError ? pinErrorId : undefined"
                :disabled="busy"
                @input="onManagePinInput"
              />
            </label>

            <p v-if="pinError" :id="pinErrorId" role="alert" class="text-xs font-medium text-negative">
              {{ pinError }}
            </p>

            <div class="flex gap-2">
              <button
                type="button"
                class="min-h-9 flex-1 rounded-lg border border-line-strong px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-3"
                :disabled="busy"
                @click="clearPinForm"
              >
                {{ t('common.cancel') }}
              </button>
              <button type="submit" class="btn-primary flex-1 text-xs" :disabled="busy">
                {{ t('common.save') }}
              </button>
            </div>
          </form>
        </div>
      </div>

      <!-- Cambio passphrase e disattivazione blocco locale -->
      <div class="card space-y-4">
        <h3 class="text-sm font-semibold text-ink-2">
          <i class="fa-solid fa-key mr-1 text-ink-3" aria-hidden="true"></i>
          {{ t('settings.security.passphraseSectionTitle') }}
        </h3>

        <div class="space-y-3">
          <button
            v-if="!changeFormOpen"
            type="button"
            class="min-h-10 w-full rounded-lg border border-line-strong px-3 py-2 text-xs font-medium text-ink-2 hover:bg-surface-2"
            :disabled="busy"
            @click="changeFormOpen = true"
          >
            {{ t('settings.security.changePassphrase') }}
          </button>

          <form
            v-else
            method="post"
            novalidate
            class="space-y-3 rounded-lg border border-line bg-surface-2 p-3"
            @submit.prevent="handleChangePassphrase"
          >
            <input
              type="text"
              name="username"
              autocomplete="username"
              :value="auth.username"
              readonly
              class="sr-only"
              tabindex="-1"
              aria-hidden="true"
            />
            <label class="block space-y-1">
              <span class="field-label block text-xs font-medium text-ink-3">
                {{ t('settings.security.confirmCurrentPassphrase') }}
              </span>
              <div class="relative">
                <input
                  v-model="currentPassphrase"
                  name="current-password"
                  :type="showCurrentPassphrase ? 'text' : 'password'"
                  autocomplete="current-password"
                  class="field w-full border border-line-strong px-3 py-2 pr-11 text-sm text-ink"
                  :aria-invalid="Boolean(changeError)"
                  :aria-describedby="changeError ? changeErrorId : undefined"
                  :disabled="busy"
                  @input="changeError = ''"
                />
                <button
                  type="button"
                  class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
                  :aria-label="showCurrentPassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                  :aria-pressed="showCurrentPassphrase"
                  :disabled="busy"
                  @click="showCurrentPassphrase = !showCurrentPassphrase"
                >
                  <i :class="showCurrentPassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
                </button>
              </div>
            </label>

            <label class="block space-y-1">
              <span class="field-label block text-xs font-medium text-ink-3">
                {{ t('settings.security.newPassphraseLabel', { min: MIN_PASSWORD_LENGTH }) }}
              </span>
              <div class="relative">
                <input
                  v-model="nextPassphrase"
                  name="new-password"
                  :type="showNextPassphrase ? 'text' : 'password'"
                  autocomplete="new-password"
                  class="field w-full border border-line-strong px-3 py-2 pr-11 text-sm text-ink"
                  :aria-invalid="Boolean(changeError)"
                  :aria-describedby="changeError ? changeErrorId : undefined"
                  :disabled="busy"
                  @input="changeError = ''"
                />
                <button
                  type="button"
                  class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
                  :aria-label="showNextPassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                  :aria-pressed="showNextPassphrase"
                  :disabled="busy"
                  @click="showNextPassphrase = !showNextPassphrase"
                >
                  <i :class="showNextPassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
                </button>
              </div>
            </label>

            <label class="block space-y-1">
              <span class="field-label block text-xs font-medium text-ink-3">
                {{ t('settings.security.passphraseRepeatLabel') }}
              </span>
              <input
                v-model="nextPassphraseConfirm"
                name="confirm-new-password"
                :type="showNextPassphrase ? 'text' : 'password'"
                autocomplete="new-password"
                class="field w-full border border-line-strong px-3 py-2 text-sm text-ink"
                :aria-invalid="Boolean(changeError)"
                :aria-describedby="changeError ? changeErrorId : undefined"
                :disabled="busy"
                @input="changeError = ''"
              />
            </label>

            <p v-if="changeError" :id="changeErrorId" role="alert" class="text-xs font-medium text-negative">
              {{ changeError }}
            </p>

            <div class="flex gap-2">
              <button
                type="button"
                class="min-h-9 flex-1 rounded-lg border border-line-strong px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-3"
                :disabled="busy"
                @click="clearChangeForm"
              >
                {{ t('common.cancel') }}
              </button>
              <button type="submit" class="btn-primary flex-1 text-xs" :disabled="busy">
                {{ t('common.save') }}
              </button>
            </div>
          </form>
        </div>

        <div class="space-y-3 border-t border-line-soft pt-3">
          <button
            v-if="!disableFormOpen"
            type="button"
            class="min-h-10 w-full rounded-lg border border-negative-line bg-negative-soft px-3 py-2 text-xs font-medium text-negative-strong hover:bg-negative-soft-2"
            :disabled="busy"
            @click="disableFormOpen = true"
          >
            {{ t('settings.security.disableButton') }}
          </button>

          <form
            v-else
            method="post"
            novalidate
            class="space-y-3 rounded-lg border border-negative-line bg-negative-soft p-3"
            @submit.prevent="handleDisableLock"
          >
            <p class="text-xs text-negative-strong">{{ t('settings.security.disableWarning') }}</p>
            <input
              type="text"
              name="username"
              autocomplete="username"
              :value="auth.username"
              readonly
              class="sr-only"
              tabindex="-1"
              aria-hidden="true"
            />
            <label class="block space-y-1">
              <span class="field-label block text-xs font-medium text-ink-3">
                {{ t('settings.security.confirmCurrentPassphrase') }}
              </span>
              <div class="relative">
                <input
                  v-model="disablePassphrase"
                  name="password"
                  :type="showDisablePassphrase ? 'text' : 'password'"
                  autocomplete="current-password"
                  class="field w-full border border-line-strong px-3 py-2 pr-11 text-sm text-ink"
                  :aria-invalid="Boolean(disableError)"
                  :aria-describedby="disableError ? disableErrorId : undefined"
                  :disabled="busy"
                  @input="disableError = ''"
                />
                <button
                  type="button"
                  class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
                  :aria-label="showDisablePassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                  :aria-pressed="showDisablePassphrase"
                  :disabled="busy"
                  @click="showDisablePassphrase = !showDisablePassphrase"
                >
                  <i :class="showDisablePassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
                </button>
              </div>
            </label>

            <p v-if="disableError" :id="disableErrorId" role="alert" class="text-xs font-medium text-negative">
              {{ disableError }}
            </p>

            <div class="flex gap-2">
              <button
                type="button"
                class="min-h-9 flex-1 rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-2"
                :disabled="busy"
                @click="clearDisableForm"
              >
                {{ t('common.cancel') }}
              </button>
              <button
                type="submit"
                class="min-h-9 flex-1 rounded-lg bg-negative-fill px-3 py-1.5 text-xs font-medium text-on-color hover:bg-negative-fill-strong disabled:opacity-50"
                :disabled="busy"
              >
                {{ t('settings.security.disableConfirm') }}
              </button>
            </div>
          </form>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.pin-masked {
  -webkit-text-security: disc;
}
</style>
