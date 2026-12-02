<script setup lang="ts">
/**
 * Modale one-shot per la Recovery Key Zero-Knowledge (PKT-25.7):
 * copia negli appunti, download `.txt` via Blob e stampa in-page `@media print`
 * compatibile con CSP `script-src 'self'` e `COOP: same-origin`.
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import BaseModal from '@/components/BaseModal.vue'
import { useFormat } from '@/i18n'
import { useUiStore } from '@/stores/ui'
import { buildRecoveryKeyText, downloadTextFile, sanitizeDownloadFilename } from '@/utils/authUi'

const props = defineProps<{
  open: boolean
  username: string
  recoveryKey: string
}>()

const emit = defineEmits<{
  confirmed: []
}>()

const { t, locale } = useFormat()
const ui = useUiStore()

const confirmed = ref(false)
const generatedAt = ref('')
let printCleanupTimer: ReturnType<typeof setTimeout> | undefined

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      confirmed.value = false
      generatedAt.value = new Intl.DateTimeFormat(locale.value, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date())
    } else {
      cleanupPrintClass()
    }
  },
  { immediate: true },
)

const formattedText = computed(() =>
  buildRecoveryKeyText({
    username: props.username,
    recoveryKey: props.recoveryKey,
    generatedAt: generatedAt.value,
    title: t('account.recovery.fileTitle'),
    usernameLabel: t('account.recovery.usernameLabel'),
    keyLabel: t('account.recovery.keyLabel'),
    createdLabel: t('account.recovery.createdLabel'),
    warning: t('account.recovery.warning'),
  }),
)

function cleanupPrintClass() {
  clearTimeout(printCleanupTimer)
  printCleanupTimer = undefined
  if (typeof document !== 'undefined') {
    document.body.classList.remove('pk-printing-recovery')
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('afterprint', cleanupPrintClass)
  }
}

async function copyKey() {
  if (!props.recoveryKey || typeof navigator === 'undefined' || !navigator.clipboard) return
  try {
    await navigator.clipboard.writeText(props.recoveryKey)
    ui.toast(t('account.recovery.copiedToast'))
  } catch {
    // Alcuni contesti bloccano clipboard senza focus: l'utente può comunque selezionare il testo `select-all`.
  }
}

function downloadKey() {
  if (!props.recoveryKey) return
  downloadTextFile(sanitizeDownloadFilename(props.username), formattedText.value)
  ui.toast(t('account.recovery.downloadedToast'))
}

function printKey() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof window.print !== 'function') return
  cleanupPrintClass()
  document.body.classList.add('pk-printing-recovery')
  window.addEventListener('afterprint', cleanupPrintClass, { once: true })
  window.print()
  // Fallback nel caso il browser non emetta `afterprint` (es. annullamento rapido su mobile).
  printCleanupTimer = setTimeout(cleanupPrintClass, 1500)
}

function confirmSaved() {
  if (!confirmed.value) return
  cleanupPrintClass()
  emit('confirmed')
}

onBeforeUnmount(() => {
  cleanupPrintClass()
})
</script>

<template>
  <BaseModal :open="open" :title="t('account.recovery.modalTitle')" @close="confirmed && confirmSaved()">
    <div class="pk-recovery-print-sheet space-y-4 text-sm">
      <div class="rounded-lg border border-caution-line bg-caution-soft px-3 py-2 text-xs text-caution-strong">
        <i class="fa-solid fa-triangle-exclamation mr-1" aria-hidden="true"></i>
        {{ t('account.recovery.warning') }}
      </div>

      <div class="space-y-2 rounded-xl border border-line bg-surface-2 p-3">
        <p class="text-xs text-ink-4">
          {{ t('account.recovery.usernameLabel') }}: <strong class="text-ink">@{{ username }}</strong>
        </p>
        <p class="text-xs text-ink-4">{{ t('account.recovery.keyLabel') }}</p>
        <p
          class="select-all break-all rounded-lg border border-line-strong bg-surface px-3 py-2.5 font-mono text-xs font-semibold tracking-wider text-ink-strong"
        >
          {{ recoveryKey }}
        </p>
        <p class="text-xs text-ink-4">{{ t('account.recovery.createdLabel') }}: {{ generatedAt }}</p>
      </div>

      <div class="pk-no-print flex flex-wrap gap-2">
        <button
          type="button"
          class="min-h-10 flex-1 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
          @click="copyKey"
        >
          <i class="fa-solid fa-copy mr-1" aria-hidden="true"></i> {{ t('account.recovery.copy') }}
        </button>
        <button
          type="button"
          class="min-h-10 flex-1 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
          @click="downloadKey"
        >
          <i class="fa-solid fa-download mr-1" aria-hidden="true"></i> {{ t('account.recovery.download') }}
        </button>
        <button
          type="button"
          class="min-h-10 flex-1 rounded-lg border border-line-strong px-3 text-xs font-medium text-ink-2 hover:bg-surface-2"
          @click="printKey"
        >
          <i class="fa-solid fa-print mr-1" aria-hidden="true"></i> {{ t('account.recovery.print') }}
        </button>
      </div>

      <label class="pk-no-print flex cursor-pointer items-start gap-2.5 rounded-lg bg-surface-2 px-3 py-2 text-xs text-ink-2">
        <input v-model="confirmed" type="checkbox" class="mt-0.5 h-4 w-4 accent-accent" />
        <span>{{ t('account.recovery.confirmCheckbox') }}</span>
      </label>

      <button type="button" class="pk-no-print btn-primary w-full" :disabled="!confirmed" @click="confirmSaved">
        {{ t('account.recovery.continueButton') }}
      </button>
    </div>
  </BaseModal>
</template>
