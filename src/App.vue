<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useFinanceStore } from '@/stores/finance'
import { useUiStore } from '@/stores/ui'
import { useAppearanceStore } from '@/stores/appearance'
import { useConfirmDelete } from '@/composables/useConfirmDelete'
import AppHeader from '@/components/AppHeader.vue'
import BackupReminder from '@/components/BackupReminder.vue'
import BottomNav from '@/components/BottomNav.vue'
import ConfirmHost from '@/components/ConfirmHost.vue'
import LockScreen from '@/components/LockScreen.vue'
import ToastHost from '@/components/ToastHost.vue'
import UpdatePrompt from '@/components/UpdatePrompt.vue'
import TransactionForm from '@/components/TransactionForm.vue'
import SearchModal from '@/components/SearchModal.vue'
import { isAnyModalOpen } from '@/components/BaseModal.vue'
import LoadErrorScreen from '@/components/LoadErrorScreen.vue'

const { t } = useI18n()
const router = useRouter()
const auth = useAuthStore()
const finance = useFinanceStore()
const ui = useUiStore()
const appearance = useAppearanceStore()
const confirmDelete = useConfirmDelete()

const privacyHidden = ref(typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false)

watch(
  () => [auth.ready, auth.locked],
  ([isReady, isLocked]) => {
    if (isReady && !isLocked) {
      auth.flushPendingNavigation((url) => router.isReady().then(() => router.push(url).catch(() => {})))
    }
  },
)

function updatePrivacyVisibility() {
  privacyHidden.value = typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function onPageHide() {
  privacyHidden.value = true
}

function onPageShow() {
  privacyHidden.value = typeof document !== 'undefined' && document.visibilityState === 'hidden'
}

function removeQuickEdit() {
  const item = ui.quickEditExpense
  if (!item) return
  void confirmDelete(item.name, () => {
    finance.deleteOneTime(item.id)
    ui.closeQuickAdd()
  })
}

function handleGlobalKeydown(e: KeyboardEvent) {
  if (!auth.ready || auth.locked) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    // Con un modulo aperto la ricerca non si apre: scegliendo un risultato si cambierebbe pagina e il modulo si
    // chiuderebbe senza chiedere, perdendo quello che si è scritto.
    if (ui.searchOpen) ui.closeSearch()
    else if (!isAnyModalOpen()) ui.searchOpen = true
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
  document.addEventListener('visibilitychange', updatePrivacyVisibility)
})

onUnmounted(() => {
  window.removeEventListener('keydown', handleGlobalKeydown)
  window.removeEventListener('pagehide', onPageHide)
  window.removeEventListener('pageshow', onPageShow)
  document.removeEventListener('visibilitychange', updatePrivacyVisibility)
})
</script>

<template>
  <div v-if="!auth.ready" class="flex min-h-dvh items-center justify-center bg-canvas px-4">
    <p class="text-sm text-ink-4">{{ t('app.loading') }}</p>
  </div>
  <LockScreen v-else-if="auth.locked" />
  <template v-else>
    <div class="flex min-h-dvh flex-col">
      <AppHeader />
      <div v-if="finance.saveError" class="bg-negative-fill px-4 py-2 text-center text-xs text-on-color">{{ t('app.saveError') }}</div>
      <div class="px-safe w-full flex-grow">
        <!-- Telefono: una colonna. Tablet e PC: menu a sinistra e contenuto largo a destra. -->
        <div class="mx-auto flex w-full max-w-xl md:max-w-6xl md:gap-6 md:px-6 md:py-6">
          <!-- Su Android (e su iOS/PC sotto 375 px, la stessa soglia di BottomNav, dove l'orb "+" sale sopra il dock) serve più spazio in fondo. -->
          <main
            class="min-w-0 flex-1 p-4 md:p-0"
            :class="
              appearance.platform === 'android'
                ? 'pb-[calc(10.5rem+env(safe-area-inset-bottom))]'
                : 'pb-[calc(6.5rem+env(safe-area-inset-bottom))] max-[374px]:pb-[calc(10rem+env(safe-area-inset-bottom))]'
            "
          >
            <p v-if="!finance.ready" class="py-10 text-center text-sm text-ink-4">{{ t('app.loading') }}</p>
            <LoadErrorScreen v-else-if="finance.loadError" />
            <template v-else>
              <BackupReminder />
              <RouterView />
            </template>
          </main>
          <BottomNav />
        </div>
      </div>
    </div>
    <TransactionForm
      :open="ui.quickAddOpen"
      kind="expense"
      :item="ui.quickEditExpense"
      :preset="ui.quickAddPreset"
      :deletable="!!ui.quickEditExpense"
      @close="ui.closeQuickAdd()"
      @delete="removeQuickEdit"
    />
    <SearchModal />
    <ConfirmHost />
    <ToastHost />
    <UpdatePrompt />
  </template>

  <!-- Privacy Screen nello switcher app iOS/Android: copre anche eventuali modali aperti. -->
  <Teleport to="body">
    <div
      v-if="auth.localLockEnabled && privacyHidden"
      class="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-3 bg-canvas select-none"
      aria-hidden="true"
    >
      <i class="fa-solid fa-wallet text-4xl text-accent-icon"></i>
      <p class="text-lg font-semibold text-ink">{{ t('app.name') }}</p>
    </div>
  </Teleport>
</template>
