<script setup lang="ts">
/**
 * Gestione account Zero-Knowledge in `/impostazioni/sicurezza` (PKT-25.7):
 * - Stato sessione account (@username, ruolo, logout)
 * - Cambio Master Password (contratto HTML Password Manager + revoca opzionale altri dispositivi)
 * - Dispositivi collegati (elenco + revoca immediata)
 * - Pannello Admin (inviti monouso e token di reset password)
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useFormat } from '@/i18n'
import type { CreatedInvite, DeviceSessionInfo, InviteInfo, PasswordResetTokenInfo } from '@/services/auth/api'
import { evaluateMasterPasswordStrength, MIN_MASTER_PASSWORD_LENGTH, normalizeUsername } from '@/services/authCrypto'
import { useAuthStore } from '@/stores/auth'
import { useBackupStore } from '@/stores/backup'
import { useFinanceStore } from '@/stores/finance'
import { useNotificationsStore } from '@/stores/notifications'
import { useSyncStore } from '@/stores/sync'
import { useUiStore } from '@/stores/ui'
import { mapAccountError, SAFARI_PASSWORD_RULES } from '@/utils/authUi'
import VaultSharingSection from './VaultSharingSection.vue'

const { t, locale } = useFormat()
const auth = useAuthStore()
const backup = useBackupStore()
const finance = useFinanceStore()
const sync = useSyncStore()
const notifications = useNotificationsStore()
const ui = useUiStore()

const busy = ref(false)

// --- Cambio Master Password ------------------------------------------------
const changeOpen = ref(false)
const currentPassword = ref('')
const newPassword = ref('')
const newPasswordConfirm = ref('')
const showCurrentPass = ref(false)
const showNewPass = ref(false)
const revokeOtherSessions = ref(true)
const changeError = ref('')

const newPasswordStrength = computed(() => evaluateMasterPasswordStrength(newPassword.value))
const newPasswordMismatch = computed(
  () => Boolean(newPasswordConfirm.value) && newPassword.value !== newPasswordConfirm.value,
)
const canChangePassword = computed(
  () =>
    Boolean(currentPassword.value) &&
    newPasswordStrength.value.valid &&
    newPassword.value === newPasswordConfirm.value &&
    !busy.value,
)

// --- Dispositivi collegati -------------------------------------------------
const sessions = ref<DeviceSessionInfo[]>([])
const sessionsLoading = ref(false)
const sessionsLoaded = ref(false)
const sessionsError = ref('')

// --- Pannello Admin --------------------------------------------------------
const invites = ref<InviteInfo[]>([])
const inviteRole = ref<'member' | 'admin'>('member')
const inviteTtlHours = ref<number>(24)
const createdInvite = ref<CreatedInvite | null>(null)
const adminError = ref('')

const resetUsername = ref('')
const resetTtlHours = ref<number>(1)
const createdReset = ref<PasswordResetTokenInfo | null>(null)
const resetError = ref('')

function formatDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso))
  } catch {
    return iso
  }
}

function strengthBarClass(score: number, barIndex: number): string {
  if (score < barIndex) return 'bg-surface-3'
  if (score <= 1) return 'bg-negative-fill'
  if (score === 2) return 'bg-caution-fill'
  return 'bg-accent-fill'
}

function clearSecrets() {
  currentPassword.value = ''
  newPassword.value = ''
  newPasswordConfirm.value = ''
  showCurrentPass.value = false
  showNewPass.value = false
  changeError.value = ''
  createdInvite.value = null
  createdReset.value = null
}

async function copyText(value: string, toastKey: string) {
  if (!value || typeof navigator === 'undefined' || !navigator.clipboard) return
  try {
    await navigator.clipboard.writeText(value)
    ui.toast(t(toastKey))
  } catch {
    // Fallback silenzioso: il valore resta selezionabile (`select-all`).
  }
}

async function loadSessions() {
  if (!auth.isAuthenticated) return
  sessionsLoading.value = true
  sessionsError.value = ''
  try {
    sessions.value = await auth.listSessions()
    sessionsLoaded.value = true
  } catch (e) {
    sessionsError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    sessionsLoading.value = false
  }
}

async function loadInvites() {
  if (!auth.isAuthenticated || !auth.isAdmin) return
  adminError.value = ''
  try {
    invites.value = await auth.listInvites()
  } catch (e) {
    adminError.value = t(`account.errors.${mapAccountError(e)}`)
  }
}

onMounted(async () => {
  if (sync.isAccountMode && !auth.isAuthenticated && !auth.accountSessionExpired) {
    await auth.refreshSession()
  }
  if (auth.isAuthenticated) {
    void loadSessions()
    if (auth.isAdmin) void loadInvites()
  }
})

async function handleLogout() {
  const ok = await ui.confirm({
    title: t('account.manage.logoutConfirmTitle'),
    message: t('account.manage.logoutConfirmText'),
    confirmLabel: t('account.manage.logout'),
  })
  if (!ok) return
  busy.value = true
  try {
    await notifications.leaveServer()
    sync.pauseForLock()
    await sync.waitForIdle()
    await auth.logoutAccount()
    if (finance.activeVaultId !== null) {
      notifications.cleanup()
      backup.cleanup()
      await finance.dispose()
      await finance.init(locale.value, null)
      if (!finance.loadError) {
        await Promise.all([backup.init(null), sync.init(null), notifications.init(null)])
      }
    }
    clearSecrets()
    sessions.value = []
    invites.value = []
    ui.toast(t('account.manage.logoutToast'))
  } finally {
    busy.value = false
  }
}

async function handleChangePassword() {
  if (!canChangePassword.value) return
  busy.value = true
  changeError.value = ''
  try {
    await auth.changeAccountPassword({
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
      revokeOtherSessions: revokeOtherSessions.value,
    })
    currentPassword.value = ''
    newPassword.value = ''
    newPasswordConfirm.value = ''
    showCurrentPass.value = false
    showNewPass.value = false
    changeOpen.value = false
    ui.toast(t('account.manage.changePasswordSuccess'))
    void loadSessions()
  } catch (e) {
    changeError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleRevokeSession(session: DeviceSessionInfo) {
  const ok = await ui.confirm({
    title: t('account.manage.deviceRevokeConfirmTitle'),
    message: t('account.manage.deviceRevokeConfirmText', { device: session.deviceName }),
    confirmLabel: t('account.manage.deviceRevoke'),
  })
  if (!ok) return
  busy.value = true
  sessionsError.value = ''
  try {
    await auth.revokeSession(session.id)
    ui.toast(t('account.manage.deviceRevokedToast'))
    if (session.current) {
      await sync.disconnect()
      sessions.value = []
    } else {
      await loadSessions()
    }
  } catch (e) {
    sessionsError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleCreateInvite() {
  if (busy.value) return
  busy.value = true
  adminError.value = ''
  try {
    createdInvite.value = await auth.createInvite({
      role: inviteRole.value,
      ttlHours: inviteTtlHours.value,
    })
    await loadInvites()
  } catch (e) {
    adminError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleRevokeInvite(inviteId: string) {
  if (busy.value) return
  busy.value = true
  adminError.value = ''
  try {
    await auth.revokeInvite(inviteId)
    ui.toast(t('account.manage.inviteRevokedToast'))
    await loadInvites()
  } catch (e) {
    adminError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

async function handleCreateReset() {
  const cleanUser = normalizeUsername(resetUsername.value)
  if (!cleanUser || busy.value) return
  busy.value = true
  resetError.value = ''
  try {
    createdReset.value = await auth.createPasswordReset(cleanUser, resetTtlHours.value)
    resetUsername.value = ''
  } catch (e) {
    resetError.value = t(`account.errors.${mapAccountError(e)}`)
  } finally {
    busy.value = false
  }
}

onBeforeUnmount(() => {
  clearSecrets()
})
</script>

<template>
  <div v-if="sync.available !== false || auth.isAuthenticated || sync.isAccountMode" class="card space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-sm font-semibold text-ink-2">
        <i class="fa-solid fa-user-shield mr-1.5 text-sync" aria-hidden="true"></i>
        {{ t('account.manage.title') }}
      </h3>
      <span
        v-if="auth.isAuthenticated && auth.accountUser"
        class="rounded-full px-2.5 py-0.5 text-xs font-medium"
        :class="auth.isAdmin ? 'bg-accent-soft text-accent' : 'bg-surface-3 text-ink-3'"
      >
        {{ auth.isAdmin ? t('account.manage.roleAdmin') : t('account.manage.roleMember') }}
      </span>
    </div>

    <!-- Sessione scaduta / revocata -->
    <div
      v-if="!auth.isAuthenticated && sync.isAccountMode && auth.accountSessionExpired"
      class="space-y-2 rounded-lg border border-negative-line bg-negative-soft px-3 py-2.5 text-xs text-negative-strong"
      role="alert"
    >
      <p>{{ t('account.manage.sessionExpiredBanner') }}</p>
      <RouterLink
        to="/impostazioni/sincronizzazione"
        class="inline-flex min-h-9 items-center font-semibold underline"
      >
        {{ t('account.manage.reauthLink') }}
      </RouterLink>
    </div>

    <!-- Non connesso ad account -->
    <div v-else-if="!auth.isAuthenticated" class="space-y-2 text-xs text-ink-4">
      <p>{{ t('account.manage.notConnectedHint') }}</p>
      <RouterLink
        to="/impostazioni/sincronizzazione"
        class="inline-flex min-h-9 items-center rounded-lg border border-line-strong px-3 font-medium text-ink-2 hover:bg-surface-2"
      >
        {{ t('account.manage.openSyncLink') }}
      </RouterLink>
    </div>

    <!-- Account autenticato -->
    <template v-else-if="auth.accountUser">
      <div class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-2 px-3 py-2.5 text-xs">
        <div class="space-y-0.5">
          <p class="font-semibold text-ink">
            {{ t('account.manage.signedInAs', { username: `@${auth.accountUser.username}` }) }}
          </p>
          <p v-if="auth.activeVault" class="text-ink-4">
            {{ t('account.manage.activeVault', { name: auth.activeVault.name }) }}
          </p>
        </div>
        <button
          type="button"
          class="min-h-9 rounded-lg border border-line-strong px-3 text-xs font-medium text-negative-strong hover:bg-surface"
          :disabled="busy"
          @click="handleLogout"
        >
          {{ t('account.manage.logout') }}
        </button>
      </div>

      <!-- Cambio Master Password -->
      <div class="space-y-3 border-t border-line-soft pt-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <p class="text-xs font-medium text-ink-2">{{ t('account.manage.changePasswordTitle') }}</p>
            <p class="text-xs text-ink-4">{{ t('account.manage.changePasswordHint') }}</p>
          </div>
          <button
            type="button"
            class="min-h-9 shrink-0 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
            @click="changeOpen = !changeOpen"
          >
            {{ changeOpen ? t('common.cancel') : t('account.manage.changePasswordButton') }}
          </button>
        </div>

        <form v-if="changeOpen" method="post" class="space-y-2.5" @submit.prevent="handleChangePassword">
          <input
            type="text"
            name="username"
            autocomplete="username"
            :value="auth.accountUser.username"
            readonly
            class="sr-only"
            tabindex="-1"
            aria-hidden="true"
          />

          <label class="block">
            <span class="field-label">{{ t('account.manage.currentPassword') }}</span>
            <div class="relative flex items-center">
              <input
                v-model="currentPassword"
                :type="showCurrentPass ? 'text' : 'password'"
                name="currentPassword"
                autocomplete="current-password"
                class="field pr-10"
              />
              <button
                type="button"
                class="icon-btn absolute right-1 h-8 w-8 text-ink-4"
                :aria-label="showCurrentPass ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                @click="showCurrentPass = !showCurrentPass"
              >
                <i class="fa-solid" :class="showCurrentPass ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>
              </button>
            </div>
          </label>

          <label class="block">
            <span class="field-label">{{ t('account.manage.newPassword', { min: MIN_MASTER_PASSWORD_LENGTH }) }}</span>
            <div class="relative flex items-center">
              <input
                v-model="newPassword"
                :type="showNewPass ? 'text' : 'password'"
                name="newPassword"
                autocomplete="new-password"
                :passwordrules="SAFARI_PASSWORD_RULES"
                class="field pr-10"
              />
              <button
                type="button"
                class="icon-btn absolute right-1 h-8 w-8 text-ink-4"
                :aria-label="showNewPass ? t('lock.hidePassphrase') : t('lock.showPassphrase')"
                @click="showNewPass = !showNewPass"
              >
                <i class="fa-solid" :class="showNewPass ? 'fa-eye-slash' : 'fa-eye'" aria-hidden="true"></i>
              </button>
            </div>
          </label>

          <div v-if="newPassword" class="space-y-1.5" aria-live="polite">
            <div class="grid grid-cols-4 gap-1">
              <span
                v-for="idx in 4"
                :key="idx"
                class="h-1.5 rounded-full transition-colors"
                :class="strengthBarClass(newPasswordStrength.score, idx)"
              ></span>
            </div>
            <p class="text-xs font-medium text-ink-3">
              {{ t('account.strength.label', { level: t(`account.strength.levels.${newPasswordStrength.score}`) }) }}
            </p>
            <p v-for="code in newPasswordStrength.feedback" :key="code" class="text-xs text-caution">
              {{ t(`account.strength.feedback.${code}`) }}
            </p>
          </div>

          <label class="block">
            <span class="field-label">{{ t('account.manage.newPasswordConfirm') }}</span>
            <input
              v-model="newPasswordConfirm"
              :type="showNewPass ? 'text' : 'password'"
              name="newPasswordConfirm"
              autocomplete="new-password"
              class="field"
              :aria-invalid="newPasswordMismatch ? 'true' : undefined"
            />
            <span v-if="newPasswordMismatch" class="mt-1 block text-xs text-negative">
              {{ t('account.register.passwordMismatch') }}
            </span>
          </label>

          <label class="flex cursor-pointer items-center gap-2 text-xs text-ink-2">
            <input v-model="revokeOtherSessions" type="checkbox" class="h-4 w-4 accent-accent" />
            <span>{{ t('account.manage.revokeOtherSessions') }}</span>
          </label>

          <p v-if="changeError" class="text-xs text-negative" role="alert">{{ changeError }}</p>

          <button type="submit" class="btn-primary w-full" :disabled="!canChangePassword">
            {{ t('account.manage.changePasswordButton') }}
          </button>
        </form>
      </div>

      <!-- Dispositivi collegati -->
      <div class="space-y-2.5 border-t border-line-soft pt-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <p class="text-xs font-medium text-ink-2">{{ t('account.manage.devicesTitle') }}</p>
            <p class="text-xs text-ink-4">{{ t('account.manage.devicesHint') }}</p>
          </div>
          <button
            type="button"
            class="min-h-9 shrink-0 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
            :disabled="sessionsLoading"
            @click="loadSessions"
          >
            {{ t('account.manage.devicesRefresh') }}
          </button>
        </div>

        <p v-if="sessionsLoading && !sessionsLoaded" class="text-xs text-ink-4">
          {{ t('account.manage.devicesLoading') }}
        </p>
        <p v-else-if="sessionsError" class="text-xs text-negative" role="alert">{{ sessionsError }}</p>
        <p v-else-if="!sessions.length" class="text-xs text-ink-4">{{ t('account.manage.devicesEmpty') }}</p>

        <ul v-else class="space-y-2">
          <li
            v-for="s in sessions"
            :key="s.id"
            class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-xs"
          >
            <div class="space-y-0.5">
              <p class="font-medium text-ink">
                {{ s.deviceName }}
                <span
                  v-if="s.current"
                  class="ml-1.5 rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent"
                >
                  {{ t('account.manage.deviceCurrent') }}
                </span>
              </p>
              <p class="text-ink-4">
                {{ t('account.manage.deviceLastSeen', { when: formatDateTime(s.lastSeenAt) }) }}
              </p>
            </div>
            <button
              type="button"
              class="min-h-9 rounded-lg border border-line-strong px-3 text-xs font-medium text-negative-strong hover:bg-surface-2"
              :disabled="busy"
              @click="handleRevokeSession(s)"
            >
              {{ t('account.manage.deviceRevoke') }}
            </button>
          </li>
        </ul>
      </div>

      <!-- Condivisione archivi famiglia / coppia (ECDH P-256) -->
      <VaultSharingSection />

      <!-- Pannello Admin (inviti monouso e token di reset) -->
      <div v-if="auth.isAdmin" class="space-y-4 border-t border-line-soft pt-3">
        <h4 class="text-xs font-semibold uppercase tracking-wide text-ink-3">
          {{ t('account.manage.adminTitle') }}
        </h4>

        <!-- Inviti monouso -->
        <div class="space-y-2.5">
          <div>
            <p class="text-xs font-medium text-ink-2">{{ t('account.manage.invitesTitle') }}</p>
            <p class="text-xs text-ink-4">{{ t('account.manage.invitesHint') }}</p>
          </div>

          <div class="flex flex-wrap items-end gap-2">
            <label class="min-w-28 flex-1">
              <span class="field-label">{{ t('account.manage.inviteRole') }}</span>
              <select v-model="inviteRole" class="field">
                <option value="member">{{ t('account.manage.roleMember') }}</option>
                <option value="admin">{{ t('account.manage.roleAdmin') }}</option>
              </select>
            </label>
            <label class="min-w-28 flex-1">
              <span class="field-label">{{ t('account.manage.inviteTtl') }}</span>
              <select v-model.number="inviteTtlHours" class="field">
                <option :value="1">{{ t('account.manage.hoursOption.h1') }}</option>
                <option :value="24">{{ t('account.manage.hoursOption.h24') }}</option>
                <option :value="72">{{ t('account.manage.hoursOption.h72') }}</option>
                <option :value="168">{{ t('account.manage.hoursOption.h168') }}</option>
              </select>
            </label>
            <button type="button" class="btn-primary min-h-10" :disabled="busy" @click="handleCreateInvite">
              {{ t('account.manage.inviteCreate') }}
            </button>
          </div>

          <div
            v-if="createdInvite"
            class="space-y-2 rounded-lg border border-accent-line bg-accent-soft px-3 py-2 text-xs"
          >
            <p class="font-medium text-accent">{{ t('account.manage.inviteCreatedTitle') }}</p>
            <div class="flex items-center gap-2">
              <code class="select-all break-all rounded bg-surface px-2 py-1 font-mono text-ink-strong">
                {{ createdInvite.code }}
              </code>
              <button
                type="button"
                class="min-h-8 shrink-0 rounded border border-line-strong bg-surface px-2.5 text-xs font-medium text-ink-2"
                @click="copyText(createdInvite.code, 'account.manage.inviteCopiedToast')"
              >
                {{ t('account.manage.inviteCopy') }}
              </button>
            </div>
          </div>

          <p v-if="adminError" class="text-xs text-negative" role="alert">{{ adminError }}</p>
          <p v-else-if="!invites.length" class="text-xs text-ink-4">{{ t('account.manage.invitesEmpty') }}</p>

          <ul v-else class="space-y-1.5">
            <li
              v-for="inv in invites"
              :key="inv.id"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line px-3 py-2 text-xs"
            >
              <div class="space-y-0.5">
                <p class="font-medium text-ink">
                  {{ inv.role === 'admin' ? t('account.manage.roleAdmin') : t('account.manage.roleMember') }}
                  ·
                  <span
                    :class="
                      inv.status === 'active'
                        ? 'text-accent'
                        : inv.status === 'used'
                          ? 'text-ink-3'
                          : 'text-caution'
                    "
                  >
                    {{ t(`account.manage.inviteStatus.${inv.status}`) }}
                  </span>
                </p>
                <p class="text-ink-4">
                  {{
                    inv.usedBy
                      ? t('account.manage.inviteUsedBy', { user: `@${inv.usedBy}` })
                      : t('account.manage.inviteExpires', { when: formatDateTime(inv.expiresAt) })
                  }}
                </p>
              </div>
              <button
                v-if="inv.status === 'active'"
                type="button"
                class="min-h-8 rounded-lg border border-line-strong px-2.5 text-xs font-medium text-negative-strong hover:bg-surface-2"
                :disabled="busy"
                @click="handleRevokeInvite(inv.id)"
              >
                {{ t('account.manage.inviteRevoke') }}
              </button>
            </li>
          </ul>
        </div>

        <!-- Token di reset password -->
        <div class="space-y-2.5 border-t border-line-soft pt-3">
          <div>
            <p class="text-xs font-medium text-ink-2">{{ t('account.manage.resetTitle') }}</p>
            <p class="text-xs text-ink-4">{{ t('account.manage.resetHint') }}</p>
          </div>

          <div class="flex flex-wrap items-end gap-2">
            <label class="min-w-36 flex-1">
              <span class="field-label">{{ t('account.manage.resetUsername') }}</span>
              <input
                v-model="resetUsername"
                type="text"
                autocomplete="off"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                class="field"
                :placeholder="t('account.login.usernamePlaceholder')"
              />
            </label>
            <label class="min-w-28">
              <span class="field-label">{{ t('account.manage.resetTtl') }}</span>
              <select v-model.number="resetTtlHours" class="field">
                <option :value="1">{{ t('account.manage.hoursOption.h1') }}</option>
                <option :value="6">{{ t('account.manage.hoursOption.h6') }}</option>
                <option :value="24">{{ t('account.manage.hoursOption.h24') }}</option>
              </select>
            </label>
            <button
              type="button"
              class="btn-primary min-h-10"
              :disabled="busy || !normalizeUsername(resetUsername)"
              @click="handleCreateReset"
            >
              {{ t('account.manage.resetCreate') }}
            </button>
          </div>

          <div
            v-if="createdReset"
            class="space-y-2 rounded-lg border border-caution-line bg-caution-soft px-3 py-2 text-xs"
          >
            <p class="font-medium text-caution-strong">
              {{ t('account.manage.resetCreatedTitle') }} (@{{ createdReset.username }})
            </p>
            <div class="flex items-center gap-2">
              <code class="select-all break-all rounded bg-surface px-2 py-1 font-mono text-ink-strong">
                {{ createdReset.resetToken }}
              </code>
              <button
                type="button"
                class="min-h-8 shrink-0 rounded border border-line-strong bg-surface px-2.5 text-xs font-medium text-ink-2"
                @click="copyText(createdReset.resetToken, 'account.manage.resetCopiedToast')"
              >
                {{ t('account.manage.resetCopy') }}
              </button>
            </div>
          </div>

          <p v-if="resetError" class="text-xs text-negative" role="alert">{{ resetError }}</p>
        </div>
      </div>
    </template>
  </div>
</template>
