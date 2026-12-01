import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'
import { router } from './router'
import { i18n } from './i18n'
import { useAuthStore } from './stores/auth'
import { useNotificationsStore } from './stores/notifications'
import { useAppearanceStore } from './stores/appearance'
import { requestPersistentStorage } from './services/storage'
import './style.css'

const app = createApp(App).use(createPinia()).use(router).use(i18n)
document.documentElement.lang = i18n.global.locale.value
// Piattaforma e tema su <html> prima del primo disegno: niente lampo con l'aspetto sbagliato.
useAppearanceStore()
app.mount('#app')

const auth = useAuthStore()
const navigateTo = (url: string) => router.isReady().then(() => router.push(url).catch(() => {}))

// Finché il blocco locale è attivo e bloccato non carica FinanceData né avvia backup/sync/notifiche.
void auth.init().then(async () => {
  if (auth.locked) return
  await auth.startUnlockedSession(i18n.global.locale.value)
  auth.flushPendingNavigation(navigateTo)
})
void requestPersistentStorage()

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (event) => {
    if (event.data?.type === 'POCKETLY_NAVIGATE' && typeof event.data.url === 'string') {
      auth.handlePushNavigate(event.data.url, navigateTo)
    } else if (event.data?.type === 'POCKETLY_PUSH_SUBSCRIPTION_CHANGED' && auth.ready && !auth.locked) {
      void useNotificationsStore().onSubscriptionChanged()
    }
  })
}
