<script setup lang="ts">
import { computed, nextTick, ref, shallowRef } from 'vue'
import { RouterLink } from 'vue-router'
import BaseModal from '@/components/BaseModal.vue'
import AccountAuthPanel, { type PendingAccountRecovery } from '@/components/settings/AccountAuthPanel.vue'
import AccountRecoveryKeyModal from '@/components/settings/AccountRecoveryKeyModal.vue'
import { useFormat } from '@/i18n'
import { useAuthStore } from '@/stores/auth'
import { useBackupStore } from '@/stores/backup'
import { useFinanceStore } from '@/stores/finance'
import { useNotificationsStore } from '@/stores/notifications'
import { useSyncStore } from '@/stores/sync'
import { useUiStore } from '@/stores/ui'
import type { FinanceData } from '@/types/models'

const auth = useAuthStore()
const backup = useBackupStore()
const sync = useSyncStore()
const finance = useFinanceStore()
const notifications = useNotificationsStore()
const ui = useUiStore()
const { t, locale } = useFormat()

const showAccountForm = ref(false)
const busy = ref(false)
const formProblem = ref('')
const pendingRecovery = shallowRef<PendingAccountRecovery | null>(null)

const lastSyncText = computed(() => {
  if (!sync.lastSyncedAt) return ''
  const when = new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(sync.lastSyncedAt),
  )
  return t('sync.lastSync', { when })
})

const defaultAuthTab = computed<'login' | 'register'>(() => {
  if (sync.problem === 'legacyRetired') return 'login'
  if (sync.authMode === 'legacy') return 'register'
  return 'login'
})

function onConnected() {
  showAccountForm.value = false
  formProblem.value = ''
}

function onRecoveryReady(payload: PendingAccountRecovery) {
  pendingRecovery.value = payload
}

async function finishRecoveryModal() {
  const pending = pendingRecovery.value
  pendingRecovery.value = null
  await nextTick()
  if (!pending || !pending.vaultId) {
    onConnected()
    return
  }
  busy.value = true
  formProblem.value = ''
  try {
    if (sync.enabled && !sync.isAccountMode) {
      try {
        await notifications.leaveServer()
      } catch {
        // Best-effort se il server è già passato in modalità account (410).
      }
      await sync.disconnect()
    }
    await auth.switchVault(pending.vaultId, locale.value)
    if (!sync.enabled && !sync.pendingChoice) {
      const outcome = await sync.connectAccountVault(pending.vaultId, pending.vaultDek, pending.keyVersion)
      if (outcome === 'done') {
        ui.toast(t('account.register.successToast'))
      }
    } else if (sync.enabled) {
      ui.toast(t('account.register.successToast'))
    }
    onConnected()
  } catch (e) {
    formProblem.value = t(`sync.problem.${sync.problemOf(e)}`)
  } finally {
    busy.value = false
  }
}

async function choose(source: 'server' | 'device') {
  busy.value = true
  try {
    await sync.choose(source)
    showAccountForm.value = false
    ui.toast(t('sync.connected'))
  } catch (e) {
    sync.cancelChoice()
    formProblem.value = t(`sync.problem.${sync.problemOf(e)}`)
  } finally {
    busy.value = false
  }
}

async function disconnect() {
  const ok = await ui.confirm({
    title: t('sync.disconnectTitle'),
    message: t('sync.disconnectText'),
    confirmLabel: t('sync.disconnectButton'),
  })
  if (!ok) return
  // Prima di scollegare, si tolgono dal server iscrizione e promemoria di questo dispositivo.
  await notifications.leaveServer()
  await sync.disconnect()
  if (auth.isAuthenticated) {
    await auth.logoutAccount()
  }
  if (finance.activeVaultId !== null) {
    notifications.cleanup()
    backup.cleanup()
    await finance.dispose()
    await finance.init(locale.value, null)
    if (!finance.loadError) {
      await Promise.all([backup.init(null), sync.init(null), notifications.init(null)])
    }
  }
}

const entries = (d: FinanceData) =>
  d.oneTimeExpenses.length + d.recurringExpenses.length + d.incomes.length + d.loans.length
</script>

<template>
  <div class="card space-y-3">
    <h3 class="text-sm font-semibold text-ink-2">
      <i class="fa-solid fa-cloud mr-1 text-sync" aria-hidden="true"></i> {{ t('sync.title') }}
    </h3>

    <p v-if="sync.available === null" class="text-xs text-ink-4">{{ t('app.loading') }}</p>
    <p v-else-if="!sync.available" class="text-xs text-ink-4">{{ t('sync.unavailable') }}</p>
    <p v-else-if="!sync.cryptoAvailable" class="text-xs text-caution">{{ t('sync.needsHttps') }}</p>

    <template v-else>
      <p class="text-xs text-ink-4">{{ t('sync.hint') }}</p>

      <!-- Sincronizzazione attiva -->
      <div v-if="sync.enabled && !showAccountForm" class="space-y-3">
        <div class="rounded-lg bg-surface-2 px-3 py-2 text-xs" role="status">
          <p
            class="font-medium"
            :class="
              sync.status === 'error'
                ? 'text-negative-strong'
                : sync.status === 'offline'
                  ? 'text-caution'
                  : 'text-ink-2'
            "
          >
            {{ t(`sync.status.${sync.status}`) }}
          </p>
          <p v-if="auth.accountUser" class="text-ink-3">
            {{ t('account.manage.signedInAs', { username: `@${auth.accountUser.username}` }) }}
          </p>
          <p v-if="sync.isAccountMode && auth.activeVault" class="text-ink-3">
            {{ t('account.manage.activeVault', { name: auth.activeVault.name }) }}
          </p>
          <p v-if="sync.problem && sync.problem !== 'offline'" class="text-negative-strong">
            {{ t(`sync.problem.${sync.problem}`) }}
          </p>
          <p v-if="lastSyncText" class="text-ink-4">{{ lastSyncText }}</p>
        </div>

        <!-- Migrazione guidata da vecchia chiave condivisa verso account Pocketly -->
        <div
          v-if="!sync.isAccountMode || sync.problem === 'legacyRetired'"
          class="space-y-2 rounded-lg border border-caution-line bg-caution-soft px-3 py-2.5 text-xs text-caution-strong"
        >
          <p class="font-semibold">
            {{
              sync.problem === 'legacyRetired'
                ? t('account.migration.legacyRetiredTitle')
                : t('account.migration.legacyConnectedTitle')
            }}
          </p>
          <p>
            {{
              sync.problem === 'legacyRetired'
                ? t('account.migration.legacyRetiredHint')
                : t('account.migration.legacyConnectedHint')
            }}
          </p>
          <div class="flex flex-wrap gap-2 pt-1">
            <button type="button" class="btn-primary min-h-9 text-xs" @click="showAccountForm = true">
              {{ t('account.migration.startButton') }}
            </button>
            <RouterLink
              to="/impostazioni/dati"
              class="inline-flex min-h-9 items-center rounded-lg border border-line-strong bg-surface px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
            >
              {{ t('account.migration.backupLink') }}
            </RouterLink>
          </div>
        </div>

        <div class="flex flex-wrap gap-2">
          <button
            v-if="sync.problem === 'sessionExpired'"
            type="button"
            class="btn-primary min-w-40 flex-1"
            @click="showAccountForm = true"
          >
            {{ t('sync.reconnect') }}
          </button>
          <button
            v-else-if="sync.isAccountMode && sync.problem !== 'legacyRetired'"
            type="button"
            class="btn-primary min-w-40 flex-1"
            :disabled="sync.status === 'syncing'"
            @click="sync.syncNow()"
          >
            {{ t('sync.syncNow') }}
          </button>

          <RouterLink
            v-if="sync.isAccountMode"
            to="/impostazioni/sicurezza"
            class="inline-flex min-h-10 min-w-40 flex-1 items-center justify-center rounded-lg border border-line-strong px-4 py-2 text-sm font-medium text-ink-2 hover:bg-surface-2"
          >
            {{ t('account.manage.title') }}
          </RouterLink>

          <button
            type="button"
            class="min-h-10 min-w-40 flex-1 rounded-lg border border-line-strong px-4 py-2 text-sm font-medium text-ink-2 hover:bg-surface-2"
            @click="disconnect"
          >
            {{ t('sync.disconnect') }}
          </button>
        </div>
      </div>

      <!-- Accesso / Registrazione 2-step / Recupero (o cambio verso account) -->
      <div v-else class="space-y-3">
        <div
          v-if="sync.authMode === 'legacy' && !sync.enabled"
          class="space-y-1 rounded-lg border border-accent-line bg-accent-soft px-3 py-2 text-xs text-ink-2"
        >
          <p class="font-semibold text-accent">{{ t('account.migration.legacyServerTitle') }}</p>
          <p>{{ t('account.migration.legacyServerHint') }}</p>
          <code class="block select-all rounded bg-surface px-2 py-1 font-mono text-[11px] text-ink-strong">
            {{ t('account.migration.cliHint') }}
          </code>
        </div>

        <AccountAuthPanel
          :initial-mode="defaultAuthTab"
          :show-cancel="sync.enabled"
          @connected="onConnected"
          @cancel="showAccountForm = false"
          @recovery-ready="onRecoveryReady"
        />

        <p v-if="formProblem" class="text-xs text-negative" role="alert">{{ formProblem }}</p>
      </div>
    </template>

    <BaseModal :open="!!sync.pendingChoice" :title="t('sync.chooseTitle')" @close="busy || sync.cancelChoice()">
      <div v-if="sync.pendingChoice" class="space-y-3 text-sm">
        <p class="text-ink-3">{{ t('sync.chooseText') }}</p>
        <p class="rounded-lg border border-caution-line bg-caution-soft px-3 py-2 text-xs font-medium text-caution-strong">
          <i class="fa-solid fa-triangle-exclamation mr-1"></i>{{ t('sync.chooseWarning') }}
        </p>
        <button
          type="button"
          class="w-full rounded-lg border border-line-strong px-4 py-3 text-left hover:bg-surface-2 disabled:opacity-50"
          :disabled="busy"
          @click="choose('server')"
        >
          <span class="block font-semibold text-ink">{{ t('sync.useServer') }}</span>
          <span class="block text-xs text-ink-4">
            {{ t('sync.sourceServer') }}: {{ t('sync.chooseCounts', { entries: entries(sync.pendingChoice.result.remote) }) }}
          </span>
          <span class="block text-xs text-negative-strong">{{ t('sync.useServerHint') }}</span>
        </button>
        <button
          type="button"
          class="w-full rounded-lg border border-line-strong px-4 py-3 text-left hover:bg-surface-2 disabled:opacity-50"
          :disabled="busy"
          @click="choose('device')"
        >
          <span class="block font-semibold text-ink">{{ t('sync.useDevice') }}</span>
          <span class="block text-xs text-ink-4">
            {{ t('sync.sourceDevice') }}: {{ t('sync.chooseCounts', { entries: entries(finance.data) }) }}
          </span>
          <span class="block text-xs text-negative-strong">{{ t('sync.useDeviceHint') }}</span>
        </button>
        <button
          type="button"
          class="min-h-10 w-full rounded-lg px-4 text-sm font-medium text-ink-3 hover:bg-surface-2"
          :disabled="busy"
          @click="sync.cancelChoice()"
        >
          {{ t('common.cancel') }}
        </button>
      </div>
    </BaseModal>

    <AccountRecoveryKeyModal
      :open="!!pendingRecovery"
      :username="pendingRecovery?.username ?? ''"
      :recoveryKey="pendingRecovery?.recoveryKey ?? ''"
      @confirmed="finishRecoveryModal"
    />
  </div>
</template>
