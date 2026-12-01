<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { NotificationRule } from '@/types/models'
import { useNotificationsStore } from '@/stores/notifications'
import { useFinanceStore } from '@/stores/finance'
import { useUiStore } from '@/stores/ui'
import NotificationRulesEditor from './NotificationRulesEditor.vue'

const { t } = useI18n()
const notifications = useNotificationsStore()
const finance = useFinanceStore()
const ui = useUiStore()

async function handleEnable() {
  const ok = await notifications.enable()
  if (ok) {
    ui.toast(t('notifications.enabledToast'))
  } else if (notifications.permission === 'denied') {
    ui.toast(t('notifications.permissionDenied'), 'error')
  }
}

async function handleDisable() {
  await notifications.disable()
  ui.toast(t('notifications.disabledToast'))
}

async function handleSendTest() {
  const ok = await notifications.sendTestNotification()
  if (ok) {
    ui.toast(t('notifications.testSent'))
    return
  }
  // Se il servizio push ha detto perché, lo si dice: "non riuscito" da solo non aiuta a capire cosa sistemare.
  const failure = notifications.lastTestFailure
  if (!failure) {
    ui.toast(t('notifications.testError'), 'error')
    return
  }
  const service = failure.service || t('notifications.testServiceUnknown')
  const detail = failure.reason ? ` (${failure.reason})` : ''
  ui.toast(t(`notifications.testFailure.${failure.cause}`, { service, detail, status: failure.status }), 'error')
}

function handleUpdateDefaultRules(rules: NotificationRule[]) {
  void notifications.setDefaultRules(rules)
}

function applyDefaults(mode: 'missing' | 'all') {
  const count = finance.applyNotificationsToRecurring(notifications.defaultRules, mode)
  ui.toast(t('notifications.appliedToast', { count }))
}

async function handleToggleDiscreet(event: Event) {
  const target = event.target as HTMLInputElement | null
  if (!target) return
  await notifications.setDiscreet(target.checked)
  ui.toast(t('notifications.discreetSaved'))
}
</script>

<template>
  <div class="card space-y-3">
    <h3 class="text-sm font-semibold text-ink-2">
      <i class="fa-solid fa-bell mr-1 text-accent-icon"></i>
      {{ t('notifications.title') }}
    </h3>
    <p class="text-xs text-ink-4">{{ t('notifications.settingsHint') }}</p>

    <!-- Supporto notifiche non disponibile -->
    <p v-if="!notifications.isSupported" class="text-xs text-caution">
      <i class="fa-solid fa-triangle-exclamation mr-1"></i>
      {{ t('notifications.unsupported') }}
    </p>

    <!-- Avviso iOS installazione su Home Screen -->
    <p v-if="notifications.iosInstallRequired" class="rounded-lg bg-caution-soft p-2.5 text-xs text-caution-strong">
      <i class="fa-solid fa-circle-info mr-1 text-caution-icon"></i>
      {{ t('notifications.iosInstallRequired') }}
    </p>

    <!-- Permessi bloccati nel browser -->
    <p v-if="notifications.permission === 'denied'" class="rounded-lg bg-negative-soft p-2.5 text-xs text-negative-strong">
      <i class="fa-solid fa-triangle-exclamation mr-1 text-negative"></i>
      {{ t('notifications.permissionDenied') }}
    </p>

    <!-- Stato attivo -->
    <div v-if="notifications.enabled" class="space-y-3">
      <template v-if="notifications.isPushActive">
        <p class="text-xs font-medium text-accent">
          <i class="fa-solid fa-check mr-1"></i>
          {{ t('notifications.modePush') }}
        </p>
        <p class="text-xs text-ink-3">{{ t('notifications.horizonHint') }}</p>
        <p v-if="notifications.scheduleProblem" class="rounded-lg bg-caution-soft p-2.5 text-xs text-caution-strong">
          <i class="fa-solid fa-triangle-exclamation mr-1"></i>
          {{ t(notifications.scheduleProblem === 'tooMany' ? 'notifications.scheduleTooMany' : 'notifications.scheduleFailed') }}
        </p>
      </template>
      <p v-else class="text-xs text-ink-3">
        <i class="fa-solid fa-circle-info mr-1 text-recurring"></i>
        {{ t('notifications.modeLocalOnly') }}
      </p>

      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="min-h-10 min-w-40 flex-1 rounded-lg border border-line-strong px-4 py-2 text-sm font-medium text-ink-2 hover:bg-surface-2 disabled:opacity-50"
          :disabled="notifications.testSending"
          @click="handleSendTest"
        >
          {{ notifications.testSending ? t('common.loading') : t('notifications.testButton') }}
        </button>
        <button
          type="button"
          class="min-h-10 min-w-40 flex-1 rounded-lg border border-negative-line bg-negative-soft px-4 py-2 text-sm font-medium text-negative-strong hover:bg-negative-soft-2"
          @click="handleDisable"
        >
          {{ t('notifications.disableDevice') }}
        </button>
      </div>
    </div>

    <!-- Stato disattivato -->
    <div v-else>
      <button
        type="button"
        class="btn-primary w-full"
        :disabled="!notifications.isSupported || notifications.permission === 'denied'"
        @click="handleEnable"
      >
        {{ t('notifications.enableDevice') }}
      </button>
    </div>

    <!-- Sezione regole predefinite per nuove ricorrenze -->
    <div class="space-y-2 border-t border-line-soft pt-3">
      <h4 class="text-xs font-semibold text-ink-2">
        {{ t('notifications.defaultRulesTitle') }}
      </h4>
      <p class="text-xs text-ink-4">{{ t('notifications.defaultRulesHint') }}</p>

      <NotificationRulesEditor
        :model-value="notifications.defaultRules"
        @update:model-value="handleUpdateDefaultRules"
      />

      <div class="flex flex-wrap gap-2 pt-2">
        <button
          type="button"
          class="min-h-9 flex-1 rounded-lg border border-line-strong px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-2 disabled:opacity-50"
          :disabled="!finance.data.recurringExpenses.length"
          @click="applyDefaults('missing')"
        >
          {{ t('notifications.applyToMissing') }}
        </button>
        <button
          type="button"
          class="min-h-9 flex-1 rounded-lg border border-line-strong px-3 py-1.5 text-xs font-medium text-ink-2 hover:bg-surface-2 disabled:opacity-50"
          :disabled="!finance.data.recurringExpenses.length"
          @click="applyDefaults('all')"
        >
          {{ t('notifications.applyToAll') }}
        </button>
      </div>
    </div>

    <!-- Opzione notifiche discrete (senza importi né descrizioni) -->
    <div class="space-y-2 border-t border-line-soft pt-3">
      <h4 class="text-xs font-semibold text-ink-2">
        {{ t('notifications.discreetTitle') }}
      </h4>
      <label class="flex cursor-pointer items-start gap-2.5 text-xs">
        <input
          type="checkbox"
          class="mt-0.5 h-4 w-4 shrink-0 rounded border-line-strong text-accent focus:ring-accent"
          :checked="notifications.discreet"
          @change="handleToggleDiscreet"
        />
        <span class="space-y-0.5">
          <span class="block font-medium text-ink-2">{{ t('notifications.discreetLabel') }}</span>
          <span class="block text-ink-4">{{ t('notifications.discreetHint') }}</span>
        </span>
      </label>
    </div>
  </div>
</template>
