<script setup lang="ts">
/**
 * Pannello autenticazione Zero-Knowledge (PKT-25.7):
 * - Login (`autocomplete="username"` + `autocomplete="current-password"`)
 * - Registrazione in 2 step (Step 1 codice invito `one-time-code`; Step 2 `username` + `new-password` ≥ 12 caratteri)
 * - Recupero accesso con token admin + Recovery Key Base32
 */
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { useFormat } from '@/i18n'
import {
  evaluateMasterPasswordStrength,
  MIN_MASTER_PASSWORD_LENGTH,
  normalizeUsername,
} from '@/services/authCrypto'
import { useAuthStore } from '@/stores/auth'
import { useNotificationsStore } from '@/stores/notifications'
import { useSyncStore } from '@/stores/sync'
import { useUiStore } from '@/stores/ui'
import { mapAccountError, SAFARI_PASSWORD_RULES } from '@/utils/authUi'

export interface PendingAccountRecovery {
  username: string
  recoveryKey: string
  vaultId: string
  vaultDek: CryptoKey
  keyVersion: number
}

type AuthModeTab = 'login' | 'register' | 'recover'

const props = withDefaults(
  defineProps<{
    initialMode?: AuthModeTab
    showCancel?: boolean
  }>(),
  { initialMode: 'login', showCancel: false },
)

const emit = defineEmits<{
  connected: []
  cancel: []
  'recovery-ready': [payload: PendingAccountRecovery]
}>()

const { t } = useFormat()
const auth = useAuthStore()
const sync = useSyncStore()
const notifications = useNotificationsStore()
const ui = useUiStore()

const mode = ref<AuthModeTab>(props.initialMode)
const busy = ref(false)
const formError = ref('')
const errorId = useId()

watch(
  () => props.initialMode,
  (next) => {
    mode.value = next
    formError.value = ''
  },
)

// --- Login -----------------------------------------------------------------
const loginUsername = ref('')
const loginPassword = ref('')
const showLoginPass = ref(false)

// --- Registrazione 2-step --------------------------------------------------
const registerStep = ref<1 | 2>(1)
const inviteCode = ref('')
const regUsername = ref('')
const regVaultName = ref('')
const regPassword = ref('')
const regPasswordConfirm = ref('')
const showRegPass = ref(false)

// --- Recupero account ------------------------------------------------------
const recUsername = ref('')
const recResetToken = ref('')
const recRecoveryKey = ref('')
const recPassword = ref('')
const recPasswordConfirm = ref('')
const showRecPass = ref(false)

const regStrength = computed(() => evaluateMasterPasswordStrength(regPassword.value))
const recStrength = computed(() => evaluateMasterPasswordStrength(recPassword.value))

const regUsernameValid = computed(() => !regUsername.value.trim() || normalizeUsername(regUsername.value) !== null)
const regPasswordMismatch = computed(
  () => Boolean(regPasswordConfirm.value) && regPassword.value !== regPasswordConfirm.value,
)
const recPasswordMismatch = computed(
  () => Boolean(recPasswordConfirm.value) && recPassword.value !== recPasswordConfirm.value,
)

const canLogin = computed(() => Boolean(loginUsername.value.trim() && loginPassword.value) && !busy.value)
const canAdvanceStep1 = computed(() => Boolean(inviteCode.value.trim()) && !busy.value)
const canRegister = computed(
  () =>
    normalizeUsername(regUsername.value) !== null &&
    regStrength.value.valid &&
    regPassword.value === regPasswordConfirm.value &&
    !busy.value,
)
const canRecover = computed(
  () =>
    normalizeUsername(recUsername.value) !== null &&
    Boolean(recResetToken.value.trim() && recRecoveryKey.value.trim()) &&
    recStrength.value.valid &&
    recPassword.value === recPasswordConfirm.value &&
    !busy.value,
)

function strengthBarClass(score: number, barIndex: number): string {
  if (score < barIndex) return 'bg-surface-3'
  if (score <= 1) return 'bg-negative-fill'
  if (score === 2) return 'bg-caution-fill'
  return 'bg-accent-fill'
}

function clearSecrets() {
  loginPassword.value = ''
  showLoginPass.value = false
  inviteCode.value = ''
  regPassword.value = ''
  regPasswordConfirm.value = ''
  showRegPass.value = false
  recResetToken.value = ''
  recRecoveryKey.value = ''
  recPassword.value = ''
  recPasswordConfirm.value = ''
  showRecPass.value = false
}

function switchTab(next: AuthModeTab) {
  mode.value = next
  formError.value = ''
}

async function detachLegacyIfNeeded() {
  if (!sync.enabled || sync.isAccountMode) return
  try {
    await notifications.leaveServer()
  } catch {
    // Best-effort: se il server è già in modalità accounts (410), si procede comunque.
  }
  await sync.disconnect()
}

async function handleLogin() {
  if (!canLogin.value) return
  busy.value = true
  formError.value = ''
  try {
    const { session, vaultDeks } = await auth.loginAccount({
      username: loginUsername.value,
      masterPassword: loginPassword.value,
    })
    loginPassword.value = ''
    showLoginPass.value = false

    const personal = session.vaults.find((v) => v.kind === 'personal') ?? session.vaults[0]
    if (personal) {
      const dek = vaultDeks.get(personal.id)
      if (dek) {
        await auth.adoptVaultContext(personal.id)
        await detachLegacyIfNeeded()
        const outcome = await sync.connectAccountVault(personal.id, dek, personal.keyVersion)
        if (outcome === 'done') {
          ui.toast(t('account.login.successToast'))
        }
      }
    }
    emit('connected')
  } catch (e) {
    formError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

function advanceToStep2() {
  if (!canAdvanceStep1.value) return
  formError.value = ''
  registerStep.value = 2
}

async function handleRegister() {
  if (!canRegister.value) return
  busy.value = true
  formError.value = ''
  try {
    const res = await auth.registerAccount({
      inviteCode: inviteCode.value,
      username: regUsername.value,
      masterPassword: regPassword.value,
      vaultName: regVaultName.value.trim() || undefined,
    })
    inviteCode.value = ''
    regPassword.value = ''
    regPasswordConfirm.value = ''
    showRegPass.value = false

    const personal = res.session.vaults.find((v) => v.kind === 'personal') ?? res.session.vaults[0]
    emit('recovery-ready', {
      username: res.session.user.username,
      recoveryKey: res.recoveryKey,
      vaultId: personal?.id ?? '',
      vaultDek: res.personalVaultDek,
      keyVersion: personal?.keyVersion ?? 1,
    })
  } catch (e) {
    formError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleRecover() {
  if (!canRecover.value) return
  busy.value = true
  formError.value = ''
  try {
    const { session, vaultDeks } = await auth.recoverAccount({
      username: recUsername.value,
      resetToken: recResetToken.value,
      recoveryKey: recRecoveryKey.value,
      newPassword: recPassword.value,
    })
    recResetToken.value = ''
    recRecoveryKey.value = ''
    recPassword.value = ''
    recPasswordConfirm.value = ''
    showRecPass.value = false

    const personal = session.vaults.find((v) => v.kind === 'personal') ?? session.vaults[0]
    if (personal) {
      const dek = vaultDeks.get(personal.id)
      if (dek) {
        await auth.adoptVaultContext(personal.id)
        await detachLegacyIfNeeded()
        const outcome = await sync.connectAccountVault(personal.id, dek, personal.keyVersion)
        if (outcome === 'done') {
          ui.toast(t('account.recover.successToast'))
        }
      }
    }
    emit('connected')
  } catch (e) {
    formError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

onBeforeUnmount(() => {
  clearSecrets()
})
</script>

<template>
  <div class="space-y-3">
    <div class="grid grid-cols-3 gap-1 rounded-xl bg-surface-2 p-1 text-xs font-medium" role="tablist">
      <button
        v-for="tab in (['login', 'register', 'recover'] as const)"
        :key="tab"
        type="button"
        role="tab"
        :aria-selected="mode === tab"
        class="min-h-9 rounded-lg px-2 py-1.5 transition"
        :class="mode === tab ? 'seg-on bg-surface text-ink shadow-sm' : 'text-ink-3 hover:text-ink'"
        @click="switchTab(tab)"
      >
        {{ t(`account.tabs.${tab}`) }}
      </button>
    </div>

    <!-- LOGIN -->
    <form v-if="mode === 'login'" method="post" class="space-y-3" @submit.prevent="handleLogin">
      <div>
        <h4 class="text-sm font-semibold text-ink">{{ t('account.login.title') }}</h4>
        <p class="mt-0.5 text-xs text-ink-4">{{ t('account.login.hint') }}</p>
      </div>

      <label class="block">
        <span class="field-label">{{ t('account.login.username') }}</span>
        <input
          v-model="loginUsername"
          type="text"
          name="username"
          autocomplete="username"
          autocapitalize="none"
          autocorrect="off"
          spellcheck="false"
          class="field"
          :placeholder="t('account.login.usernamePlaceholder')"
          :aria-invalid="formError ? 'true' : undefined"
          :aria-describedby="formError ? errorId : undefined"
        />
      </label>

      <label class="block">
        <span class="field-label">{{ t('account.login.password') }}</span>
        <div class="relative flex items-center">
          <input
            v-model="loginPassword"
            :type="showLoginPass ? 'text' : 'password'"
            name="password"
            autocomplete="current-password"
            class="field pr-10"
            :aria-invalid="formError ? 'true' : undefined"
            :aria-describedby="formError ? errorId : undefined"
          />
          <button
            type="button"
            class="icon-btn absolute right-1 h-8 w-8 text-ink-4"
            :aria-label="showLoginPass ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
            @click="showLoginPass = !showLoginPass"
          >
            <i class="fa-solid" :class="showLoginPass ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>
          </button>
        </div>
      </label>

      <p v-if="formError" :id="errorId" class="text-xs text-negative" role="alert">{{ formError }}</p>

      <div class="flex gap-2">
        <button
          v-if="showCancel"
          type="button"
          class="min-h-10 flex-1 rounded-lg border border-line-strong px-4 text-sm font-medium text-ink-2 hover:bg-surface-2"
          :disabled="busy"
          @click="emit('cancel')"
        >
          {{ t('common.cancel') }}
        </button>
        <button type="submit" class="btn-primary flex-1" :disabled="!canLogin">
          {{ busy ? t('account.login.submitting') : t('account.login.submit') }}
        </button>
      </div>
    </form>

    <!-- REGISTRAZIONE 2-STEP -->
    <template v-else-if="mode === 'register'">
      <form v-if="registerStep === 1" class="space-y-3" @submit.prevent="advanceToStep2">
        <div>
          <h4 class="text-sm font-semibold text-ink">{{ t('account.register.step1Title') }}</h4>
          <p class="mt-0.5 text-xs text-ink-4">{{ t('account.register.step1Hint') }}</p>
        </div>

        <label class="block">
          <span class="field-label">{{ t('account.register.inviteCode') }}</span>
          <input
            v-model="inviteCode"
            type="text"
            name="inviteCode"
            autocomplete="one-time-code"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            class="field font-mono"
            :placeholder="t('account.register.invitePlaceholder')"
          />
        </label>

        <div class="flex gap-2">
          <button
            v-if="showCancel"
            type="button"
            class="min-h-10 flex-1 rounded-lg border border-line-strong px-4 text-sm font-medium text-ink-2 hover:bg-surface-2"
            :disabled="busy"
            @click="emit('cancel')"
          >
            {{ t('common.cancel') }}
          </button>
          <button type="submit" class="btn-primary flex-1" :disabled="!canAdvanceStep1">
            {{ t('account.register.continue') }}
          </button>
        </div>
      </form>

      <form v-else method="post" class="space-y-3" @submit.prevent="handleRegister">
        <div>
          <h4 class="text-sm font-semibold text-ink">{{ t('account.register.step2Title') }}</h4>
          <p class="mt-0.5 text-xs text-ink-4">
            {{ t('account.register.step2Hint', { min: MIN_MASTER_PASSWORD_LENGTH }) }}
          </p>
        </div>

        <label class="block">
          <span class="field-label">{{ t('account.register.username') }}</span>
          <input
            v-model="regUsername"
            type="text"
            name="username"
            autocomplete="username"
            autocapitalize="none"
            autocorrect="off"
            spellcheck="false"
            class="field"
            :placeholder="t('account.login.usernamePlaceholder')"
            :aria-invalid="!regUsernameValid ? 'true' : undefined"
          />
          <span class="mt-1 block text-xs" :class="regUsernameValid ? 'text-ink-4' : 'text-negative'">
            {{ regUsernameValid ? t('account.register.usernameHint') : t('account.register.usernameInvalid') }}
          </span>
        </label>

        <label class="block">
          <span class="field-label">{{ t('account.register.password', { min: MIN_MASTER_PASSWORD_LENGTH }) }}</span>
          <div class="relative flex items-center">
            <input
              v-model="regPassword"
              :type="showRegPass ? 'text' : 'password'"
              name="password"
              autocomplete="new-password"
              :passwordrules="SAFARI_PASSWORD_RULES"
              class="field pr-10"
            />
            <button
              type="button"
              class="icon-btn absolute right-1 h-8 w-8 text-ink-4"
              :aria-label="showRegPass ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
              @click="showRegPass = !showRegPass"
            >
              <i class="fa-solid" :class="showRegPass ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>
            </button>
          </div>
        </label>

        <div v-if="regPassword" class="space-y-1.5" aria-live="polite">
          <div class="grid grid-cols-4 gap-1">
            <span
              v-for="idx in 4"
              :key="idx"
              class="h-1.5 rounded-full transition-colors"
              :class="strengthBarClass(regStrength.score, idx)"
            ></span>
          </div>
          <p class="text-xs font-medium text-ink-3">
            {{ t('account.strength.label', { level: t(`account.strength.levels.${regStrength.score}`) }) }}
          </p>
          <p v-for="code in regStrength.feedback" :key="code" class="text-xs text-caution">
            {{ t(`account.strength.feedback.${code}`) }}
          </p>
        </div>

        <label class="block">
          <span class="field-label">{{ t('account.register.passwordConfirm') }}</span>
          <input
            v-model="regPasswordConfirm"
            :type="showRegPass ? 'text' : 'password'"
            name="passwordConfirm"
            autocomplete="new-password"
            class="field"
            :aria-invalid="regPasswordMismatch ? 'true' : undefined"
          />
          <span v-if="regPasswordMismatch" class="mt-1 block text-xs text-negative">
            {{ t('account.register.passwordMismatch') }}
          </span>
        </label>

        <label class="block">
          <span class="field-label">{{ t('account.register.vaultName') }}</span>
          <input
            v-model="regVaultName"
            type="text"
            autocomplete="off"
            class="field"
            :placeholder="t('account.register.vaultNamePlaceholder')"
          />
        </label>

        <p v-if="formError" :id="errorId" class="text-xs text-negative" role="alert">{{ formError }}</p>

        <div class="flex gap-2">
          <button
            type="button"
            class="min-h-10 flex-1 rounded-lg border border-line-strong px-4 text-sm font-medium text-ink-2 hover:bg-surface-2"
            :disabled="busy"
            @click="registerStep = 1"
          >
            {{ t('account.register.back') }}
          </button>
          <button type="submit" class="btn-primary flex-1" :disabled="!canRegister">
            {{ busy ? t('account.register.submitting') : t('account.register.submit') }}
          </button>
        </div>
      </form>
    </template>

    <!-- RECUPERO CON RECOVERY KEY -->
    <form v-else method="post" class="space-y-3" @submit.prevent="handleRecover">
      <div>
        <h4 class="text-sm font-semibold text-ink">{{ t('account.recover.title') }}</h4>
        <p class="mt-0.5 text-xs text-ink-4">{{ t('account.recover.hint') }}</p>
      </div>

      <label class="block">
        <span class="field-label">{{ t('account.recover.username') }}</span>
        <input
          v-model="recUsername"
          type="text"
          name="username"
          autocomplete="username"
          autocapitalize="none"
          autocorrect="off"
          spellcheck="false"
          class="field"
          :placeholder="t('account.login.usernamePlaceholder')"
        />
      </label>

      <label class="block">
        <span class="field-label">{{ t('account.recover.resetToken') }}</span>
        <input
          v-model="recResetToken"
          type="text"
          name="resetToken"
          autocomplete="one-time-code"
          autocapitalize="none"
          autocorrect="off"
          spellcheck="false"
          class="field font-mono"
          :placeholder="t('account.recover.resetTokenPlaceholder')"
        />
      </label>

      <label class="block">
        <span class="field-label">{{ t('account.recover.recoveryKey') }}</span>
        <input
          v-model="recRecoveryKey"
          type="text"
          name="recoveryKey"
          autocomplete="off"
          autocapitalize="characters"
          autocorrect="off"
          spellcheck="false"
          class="field font-mono text-xs"
          :placeholder="t('account.recover.recoveryKeyPlaceholder')"
        />
      </label>

      <label class="block">
        <span class="field-label">{{ t('account.recover.newPassword', { min: MIN_MASTER_PASSWORD_LENGTH }) }}</span>
        <div class="relative flex items-center">
          <input
            v-model="recPassword"
            :type="showRecPass ? 'text' : 'password'"
            name="newPassword"
            autocomplete="new-password"
            :passwordrules="SAFARI_PASSWORD_RULES"
            class="field pr-10"
          />
          <button
            type="button"
            class="icon-btn absolute right-1 h-8 w-8 text-ink-4"
            :aria-label="showRecPass ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
            @click="showRecPass = !showRecPass"
          >
            <i class="fa-solid" :class="showRecPass ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>
          </button>
        </div>
      </label>

      <div v-if="recPassword" class="space-y-1.5" aria-live="polite">
        <div class="grid grid-cols-4 gap-1">
          <span
            v-for="idx in 4"
            :key="idx"
            class="h-1.5 rounded-full transition-colors"
            :class="strengthBarClass(recStrength.score, idx)"
          ></span>
        </div>
        <p class="text-xs font-medium text-ink-3">
          {{ t('account.strength.label', { level: t(`account.strength.levels.${recStrength.score}`) }) }}
        </p>
        <p v-for="code in recStrength.feedback" :key="code" class="text-xs text-caution">
          {{ t(`account.strength.feedback.${code}`) }}
        </p>
      </div>

      <label class="block">
        <span class="field-label">{{ t('account.recover.newPasswordConfirm') }}</span>
        <input
          v-model="recPasswordConfirm"
          :type="showRecPass ? 'text' : 'password'"
          name="newPasswordConfirm"
          autocomplete="new-password"
          class="field"
          :aria-invalid="recPasswordMismatch ? 'true' : undefined"
        />
        <span v-if="recPasswordMismatch" class="mt-1 block text-xs text-negative">
          {{ t('account.register.passwordMismatch') }}
        </span>
      </label>

      <p v-if="formError" :id="errorId" class="text-xs text-negative" role="alert">{{ formError }}</p>

      <button type="submit" class="btn-primary w-full" :disabled="!canRecover">
        {{ busy ? t('account.recover.submitting') : t('account.recover.submit') }}
      </button>
    </form>
  </div>
</template>
