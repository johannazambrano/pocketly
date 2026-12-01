<script setup lang="ts">
/**
 * Schermata di sblocco locale mostrata prima di montare qualsiasi vista quando `auth.locked === true`.
 * Usa esclusivamente i gettoni semantici di `src/style.css` e rispetta i contratti HTML per password manager:
 * - il form passphrase espone `autocomplete="username"` (`sr-only`) e `autocomplete="current-password"`;
 * - il campo PIN locale usa `type="text" inputmode="numeric" autocomplete="off"` con mascheramento CSS e attributi
 *   di esclusione (`data-1p-ignore`, `data-bwignore`, `data-lpignore`) per non sovrascrivere la password salvata.
 */
import { onBeforeUnmount, ref, useId, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  CryptoUnavailableError,
  InvalidPinError,
  MIN_PIN_LENGTH,
  WebAuthnPrfUnavailableError,
  isValidPin,
} from '@/services/authCrypto'
import { useAuthStore } from '@/stores/auth'

const { t } = useI18n()
const auth = useAuthStore()

const mode = ref<'pin' | 'passphrase'>(auth.hasPin ? 'pin' : 'passphrase')
const pin = ref('')
const passphrase = ref('')
const showPassphrase = ref(false)
const busy = ref(false)
const error = ref('')
const errorId = useId()
const headingId = useId()

watch(
  () => auth.hasPin,
  (hasPin) => {
    if (!hasPin) {
      mode.value = 'passphrase'
      pin.value = ''
      error.value = ''
    }
  },
)

function selectMode(next: 'pin' | 'passphrase') {
  if (next === mode.value) return
  mode.value = next
  error.value = ''
}

function sanitizePinInput(event: Event) {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  const digitsOnly = target.value.replace(/\D+/g, '')
  pin.value = digitsOnly
  if (target.value !== digitsOnly) target.value = digitsOnly
  if (error.value) error.value = ''
}

function clearSecrets() {
  pin.value = ''
  passphrase.value = ''
  showPassphrase.value = false
}

async function submitPin() {
  if (busy.value) return
  error.value = ''
  if (!isValidPin(pin.value)) {
    error.value = t('lock.invalidPin', { min: MIN_PIN_LENGTH })
    return
  }
  busy.value = true
  const candidate = pin.value
  try {
    await auth.unlockWithPin(candidate)
    clearSecrets()
  } catch (e) {
    pin.value = ''
    if (auth.pinDestroyed || !auth.hasPin) {
      error.value = ''
    } else if (e instanceof CryptoUnavailableError) {
      error.value = t('lock.cryptoUnavailable')
    } else if (e instanceof InvalidPinError) {
      error.value = t('lock.invalidPin', { min: MIN_PIN_LENGTH })
    } else {
      error.value = t('lock.wrongPin')
    }
  } finally {
    busy.value = false
  }
}

async function submitPassphrase() {
  if (busy.value) return
  error.value = ''
  if (!passphrase.value) {
    error.value = t('lock.wrongPassphrase')
    return
  }
  busy.value = true
  const candidate = passphrase.value
  try {
    await auth.unlockWithPassphrase(candidate)
    clearSecrets()
  } catch (e) {
    passphrase.value = ''
    if (e instanceof CryptoUnavailableError) {
      error.value = t('lock.cryptoUnavailable')
    } else {
      error.value = t('lock.wrongPassphrase')
    }
  } finally {
    busy.value = false
  }
}

async function unlockBiometric() {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    await auth.unlockWithBiometric()
    clearSecrets()
  } catch (e) {
    if (e instanceof WebAuthnPrfUnavailableError) {
      error.value = e.reason === 'cancelled' ? t('lock.biometricCancelled') : t('lock.biometricUnavailable')
    } else if (e instanceof CryptoUnavailableError) {
      error.value = t('lock.cryptoUnavailable')
    } else {
      error.value = t('lock.biometricFailed')
    }
  } finally {
    busy.value = false
  }
}

onBeforeUnmount(clearSecrets)
</script>

<template>
  <main
    class="pt-safe pb-safe px-safe flex min-h-dvh flex-col items-center justify-center bg-canvas px-4 py-8"
    :aria-labelledby="headingId"
  >
    <section class="card w-full max-w-sm space-y-5 p-6">
      <div class="flex flex-col items-center space-y-2 text-center">
        <span class="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-soft text-lg text-accent-icon" aria-hidden="true">
          <i class="fa-solid fa-lock"></i>
        </span>
        <h1 :id="headingId" class="text-xl font-semibold text-ink-strong">
          {{ t('lock.title') }}
        </h1>
        <p class="text-sm text-ink-3">
          {{ t('lock.subtitle') }}
        </p>
      </div>

      <div
        v-if="auth.pinDestroyed"
        role="alert"
        class="rounded-xl border border-caution-line bg-caution-soft px-3.5 py-2.5 text-xs text-caution-strong"
      >
        {{ t('lock.pinDestroyedNotice') }}
      </div>

      <button
        v-if="auth.canUnlockWithBiometric"
        type="button"
        class="btn-primary w-full gap-2"
        :disabled="busy"
        @click="unlockBiometric"
      >
        <i class="fa-solid fa-fingerprint" aria-hidden="true"></i>
        <span>{{ t('lock.unlockBiometric') }}</span>
      </button>

      <div
        v-if="auth.hasPin"
        class="grid grid-cols-2 gap-1 rounded-lg bg-surface-3 p-1"
        role="group"
        :aria-label="t('lock.methodSwitchLabel')"
      >
        <button
          type="button"
          class="min-h-9 rounded-md px-3 py-1.5 text-sm font-medium transition"
          :class="mode === 'pin' ? 'seg-on bg-surface text-ink shadow-sm' : 'text-ink-3 hover:text-ink'"
          :aria-pressed="mode === 'pin'"
          :disabled="busy"
          @click="selectMode('pin')"
        >
          {{ t('lock.methodPin') }}
        </button>
        <button
          type="button"
          class="min-h-9 rounded-md px-3 py-1.5 text-sm font-medium transition"
          :class="mode === 'passphrase' ? 'seg-on bg-surface text-ink shadow-sm' : 'text-ink-3 hover:text-ink'"
          :aria-pressed="mode === 'passphrase'"
          :disabled="busy"
          @click="selectMode('passphrase')"
        >
          {{ t('lock.methodPassphrase') }}
        </button>
      </div>

      <form v-if="mode === 'pin' && auth.hasPin" autocomplete="off" novalidate class="space-y-4" @submit.prevent="submitPin">
        <label class="block space-y-1.5">
          <span class="field-label block text-xs font-medium text-ink-3">{{ t('lock.pinLabel') }}</span>
          <input
            :value="pin"
            name="local-pin-code"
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
            :placeholder="t('lock.pinPlaceholder')"
            class="field pin-masked w-full border border-line-strong px-3 py-2.5 text-center text-lg tracking-[0.35em] text-ink tabular-nums"
            :aria-invalid="Boolean(error)"
            :aria-describedby="error ? errorId : undefined"
            :disabled="busy"
            @input="sanitizePinInput"
          />
        </label>

        <p v-if="error" :id="errorId" role="alert" class="text-xs font-medium text-negative">
          {{ error }}
        </p>
        <p v-if="auth.pinFailedAttempts > 0 && auth.hasPin" class="text-xs font-medium text-caution">
          {{ t('lock.pinAttemptsRemaining', { n: auth.pinAttemptsRemaining }, auth.pinAttemptsRemaining) }}
        </p>

        <button type="submit" class="btn-primary w-full" :disabled="busy">
          {{ busy ? t('lock.unlocking') : t('lock.unlock') }}
        </button>
      </form>

      <form v-else method="post" novalidate class="space-y-4" @submit.prevent="submitPassphrase">
        <!-- Campo nascosto visivamente (mai display:none) per consentire l'autofill ai password manager. -->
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
        <label class="block space-y-1.5">
          <span class="field-label block text-xs font-medium text-ink-3">{{ t('lock.passphraseLabel') }}</span>
          <div class="relative">
            <input
              v-model="passphrase"
              name="password"
              :type="showPassphrase ? 'text' : 'password'"
              autocomplete="current-password"
              :placeholder="t('lock.passphrasePlaceholder')"
              class="field w-full border border-line-strong px-3 py-2.5 pr-11 text-sm text-ink"
              :aria-invalid="Boolean(error)"
              :aria-describedby="error ? errorId : undefined"
              :disabled="busy"
              @input="error = ''"
            />
            <button
              type="button"
              class="icon-btn absolute top-1/2 right-1 -translate-y-1/2 text-ink-4 hover:text-ink"
              :aria-label="showPassphrase ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
              :aria-pressed="showPassphrase"
              :disabled="busy"
              @click="showPassphrase = !showPassphrase"
            >
              <i :class="showPassphrase ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye'" aria-hidden="true"></i>
            </button>
          </div>
        </label>

        <p v-if="error" :id="errorId" role="alert" class="text-xs font-medium text-negative">
          {{ error }}
        </p>

        <button type="submit" class="btn-primary w-full" :disabled="busy">
          {{ busy ? t('lock.unlocking') : t('lock.unlock') }}
        </button>
      </form>
    </section>
  </main>
</template>

<style scoped>
.pin-masked {
  -webkit-text-security: disc;
}
</style>
