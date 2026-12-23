import { get, set } from 'idb-keyval'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { LOCALES, i18n } from '@/i18n'
import { useAuthStore } from '@/stores/auth'
import { useFinanceStore } from '@/stores/finance'
import { useSyncStore } from '@/stores/sync'
import type { NotificationRule } from '@/types/models'
import {
  DEFAULT_NOTIFICATION_RULE,
  calculateDueLocalReminders,
  calculateUpcomingReminders,
  formatReminderMessage,
  normalizeNotifications,
  pushServiceName,
  pushTestCause,
  type PushTestCause,
} from '@/domain/notifications'
import {
  createPushApi,
  createVaultPushApi,
  type EncryptedScheduledPushItem,
  type PushApi,
} from '@/services/notifications/api'
import { encryptWebPushPayload } from '@/services/notifications/webpushCrypto'
import { base64UrlToBytes, bytesToBase64Url } from '@/utils/base64'
import { clonePlain } from '@/utils/clone'
import { formatCents } from '@/utils/money'
import { formatDate } from '@/utils/dates'
import { fingerprint, stableStringify } from '@/utils/hash'
import { newId } from '@/utils/id'
import { detectPlatform } from '@/utils/platform'
import { notificationConfigKey, notificationShownKey } from '@/services/localVault'

/** `navigator.standalone` esiste solo in Safari per iOS/iPadOS. */
type NavigatorStandalone = Navigator & { standalone?: boolean }

/**
 * Con le notifiche dal server attive, l'app lascia al server qualche minuto per consegnare il promemoria.
 * Se dopo questo margine il promemoria non risulta mostrato (il push-worker lo segna in `notifications-shown` quando arriva),
 * lo mostra l'app da sola: così un 403 di Apple, un server spento o un firewall non fanno perdere il promemoria.
 */
const PUSH_GRACE_SECONDS = 10 * 60
/** Il server accetta al massimo questo numero di voci per volta (MAX_PUSH_SCHEDULE in server/main.py). */
const MAX_SCHEDULE_ITEMS = 5000
const SYNC_DEBOUNCE_MS = 2000

export interface NotificationConfig {
  deviceId: string
  enabled: boolean
  defaultRules: NotificationRule[]
  lastScheduleHash?: string | null
  discreet?: boolean
}

export const useNotificationsStore = defineStore('notifications', () => {
  const finance = useFinanceStore()
  const sync = useSyncStore()
  const activeVaultId = ref<string | null>(null)

  function currentTargetVaultId(): string | null {
    return sync.activeVaultId ?? activeVaultId.value
  }

  function notificationTargetUrl(vaultId: string | null): string {
    return vaultId ? `/ricorrenti?vault=${encodeURIComponent(vaultId)}` : '/ricorrenti'
  }

  function resolvePushApi(): PushApi | null {
    if (!sync.enabled) return null
    if (sync.isAccountMode && sync.activeVaultId) {
      return createVaultPushApi(sync.activeVaultId, useAuthStore().authenticatedCall)
    }
    if (sync.serverKey) {
      return createPushApi(sync.serverKey)
    }
    return null
  }

  const ready = ref(false)
  const enabled = ref(false)
  const permission = ref<NotificationPermission | 'unsupported'>('default')
  const deviceId = ref('')
  const defaultRules = ref<NotificationRule[]>([{ ...DEFAULT_NOTIFICATION_RULE }])
  const lastScheduleHash = ref<string | null>(null)
  const discreet = ref(false)
  const isSyncingSchedule = ref(false)
  const testSending = ref(false)
  const pushSubscribed = ref(false)
  /**
   * Perché l'ultimo invio del calendario al server non è andato del tutto: 'tooMany' se le voci superavano il limite
   * (le più lontane non sono partite), 'failed' se l'invio non è riuscito. Null quando è andato tutto bene.
   */
  const scheduleProblem = ref<'tooMany' | 'failed' | null>(null)

  const isSupported = computed(() => {
    return typeof window !== 'undefined' && 'Notification' in window
  })

  const isPushSupported = computed(() => {
    return (
      typeof window !== 'undefined' &&
      'Notification' in window &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window
    )
  })

  const isPermissionGranted = computed(() => permission.value === 'granted')

  /** Anche un iPad che si presenta come Mac (`detectPlatform`). */
  const isIos = computed(() => {
    if (typeof navigator === 'undefined') return false
    return detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }) === 'ios'
  })

  const isStandalone = computed(() => {
    if (typeof window === 'undefined') return false
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      // Safari su iPhone/iPad: `navigator.standalone` c'è solo lì e non è nei tipi standard.
      Boolean((navigator as NavigatorStandalone).standalone)
    )
  })

  const iosInstallRequired = computed(() => {
    return isIos.value && !isStandalone.value
  })

  const mode = computed<'push' | 'local' | 'disabled'>(() => {
    if (!enabled.value || permission.value !== 'granted') return 'disabled'
    if (sync.enabled) return 'push'
    return 'local'
  })

  const isPushActive = computed(() => {
    return mode.value === 'push' && pushSubscribed.value && isPushSupported.value
  })

  function updatePermission() {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      permission.value = 'unsupported'
      return
    }
    permission.value = Notification.permission
  }

  async function getServiceWorkerRegistration(timeoutMs = 1500): Promise<ServiceWorkerRegistration | null> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null
    try {
      const existing = await navigator.serviceWorker.getRegistration()
      if (existing) return existing
      return await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ])
    } catch {
      return null
    }
  }

  async function showNotificationSafely(
    title: string,
    options: NotificationOptions,
  ): Promise<boolean> {
    const swReg = await getServiceWorkerRegistration()
    if (swReg && 'showNotification' in swReg) {
      try {
        await swReg.showNotification(title, options)
        return true
      } catch (e) {
        console.warn('showNotification via ServiceWorker fallito', e)
      }
    }

    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        const readyReg = await Promise.race([
          navigator.serviceWorker.ready,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
        ])
        if (readyReg && 'showNotification' in readyReg) {
          await readyReg.showNotification(title, options)
          return true
        }
      } catch {
        // Fallthrough
      }
    }

    if (typeof Notification !== 'undefined') {
      try {
        new Notification(title, options)
        return true
      } catch (e) {
        console.warn('new Notification fallito (es. Android Chrome)', e)
        return false
      }
    }

    return false
  }

  async function persistConfig() {
    try {
      const config: NotificationConfig = {
        deviceId: deviceId.value,
        enabled: enabled.value,
        defaultRules: defaultRules.value,
        lastScheduleHash: lastScheduleHash.value,
        discreet: discreet.value,
      }
      await set(notificationConfigKey(activeVaultId.value), clonePlain(config))
    } catch (e) {
      console.error('Salvataggio configurazione notifiche non riuscito', e)
    }
  }

  /**
   * Registra l'iscrizione push di questo dispositivo sul server.
   * Con `fresh` butta l'iscrizione del browser e ne crea una nuova: serve quando il server ha rimosso il dispositivo
   * (risposta 404/410 del servizio push), perché quella vecchia punta a un indirizzo che non funziona più.
   */
  async function subscribePush(fresh = false): Promise<boolean> {
    const api = resolvePushApi()
    if (!api) {
      pushSubscribed.value = false
      return false
    }
    const reg = await getServiceWorkerRegistration()
    if (!reg || !('pushManager' in reg)) {
      pushSubscribed.value = false
      return false
    }
    try {
      const serverConfig = await api.getConfig()
      if (!serverConfig.vapidPublicKey) {
        pushSubscribed.value = false
        return false
      }

      let sub = await reg.pushManager.getSubscription()
      const appServerKey = base64UrlToBytes(serverConfig.vapidPublicKey)
      if (sub && fresh) {
        await sub.unsubscribe()
        sub = null
      }

      if (sub && sub.options?.applicationServerKey) {
        const existingKey = new Uint8Array(sub.options.applicationServerKey)
        const matches =
          existingKey.length === appServerKey.length &&
          existingKey.every((b, i) => b === appServerKey[i])
        if (!matches) {
          await sub.unsubscribe()
          sub = null
        }
      }

      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        })
      }

      const p256dhKey = sub.getKey('p256dh')
      const authKey = sub.getKey('auth')
      if (!p256dhKey || !authKey) {
        pushSubscribed.value = false
        return false
      }

      const p256dh = bytesToBase64Url(new Uint8Array(p256dhKey))
      const auth = bytesToBase64Url(new Uint8Array(authKey))

      await api.putSubscription({
        deviceId: deviceId.value,
        endpoint: sub.endpoint,
        p256dh,
        auth,
        discreet: discreet.value,
        locale: i18n.global.locale.value,
      })
      pushSubscribed.value = true
      return true
    } catch (e) {
      console.warn('Registrazione sottoscrizione push fallita', e)
      pushSubscribed.value = false
      return false
    }
  }

  let syncScheduleRunning: Promise<void> | null = null
  let syncScheduleAgain = false
  let syncScheduleAgainForce = false

  async function runSyncPushSchedule(force: boolean): Promise<void> {
    try {
      const api = resolvePushApi()
      if (!api) return
      const serverConfig = await api.getConfig()

      // Se questo dispositivo ha le notifiche attive, si assicura di essere registrato
      // e che la chiave p256dh registrata sul server coincida con quella locale.
      if (enabled.value && permission.value === 'granted') {
        const myDevice = serverConfig.devices.find((d) => d.deviceId === deviceId.value)
        let needSubscribe = !myDevice
        if (myDevice && isPushSupported.value) {
          const reg = await getServiceWorkerRegistration()
          if (reg && 'pushManager' in reg) {
            const sub = await reg.pushManager.getSubscription()
            if (!sub) {
              needSubscribe = true
            } else {
              const localKey = sub.getKey('p256dh')
              if (localKey && bytesToBase64Url(new Uint8Array(localKey)) !== myDevice.p256dh) {
                needSubscribe = true
              }
              // Preferenze cambiate: gli altri dispositivi compongono i messaggi leggendole dal server.
              if (myDevice.discreet !== discreet.value || myDevice.locale !== i18n.global.locale.value) {
                needSubscribe = true
              }
            }
          }
        }
        if (needSubscribe) {
          // Se il server non conosce più il dispositivo, l'iscrizione del browser è da rifare da capo.
          const subscribed = await subscribePush(!myDevice)
          if (subscribed) {
            force = true
            const refreshed = await api.getConfig()
            serverConfig.devices = refreshed.devices
          }
        }
      }

      if (!serverConfig.devices.length) {
        if (lastScheduleHash.value !== null) {
          await api.putSchedule([])
          lastScheduleHash.value = null
          await persistConfig()
        }
        return
      }

      const reminders = calculateUpcomingReminders(finance.data.recurringExpenses, new Date(), 60)
      const locale = i18n.global.locale.value

      const scheduleSummary = {
        reminders: reminders.map((r) => ({ id: r.id, fireAt: r.fireAt, amount: r.amount, name: r.expenseName })),
        devices: serverConfig.devices
          .map((d) => ({
            deviceId: d.deviceId,
            p256dh: d.p256dh,
            auth: d.auth,
            discreet: d.discreet ?? null,
            locale: d.locale ?? null,
          }))
          .sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
        locale,
        discreet: discreet.value,
      }
      const currentHash = fingerprint(stableStringify(scheduleSummary))
      if (!force && currentHash === lastScheduleHash.value) {
        return
      }

      const encryptedItems: EncryptedScheduledPushItem[] = []
      const targetVaultId = currentTargetVaultId()
      const targetUrl = notificationTargetUrl(targetVaultId)
      for (const r of reminders) {
        for (const device of serverConfig.devices) {
          // Lingua e notifiche discrete sono quelle di chi riceve, non di chi pianifica.
          const deviceLocale = LOCALES.find((l) => l.code === device.locale)?.code ?? locale
          const intlTag = LOCALES.find((l) => l.code === deviceLocale)?.intl ?? deviceLocale
          const msg = formatReminderMessage(
            r,
            (key, values) => i18n.global.t(key, values ?? {}, { locale: deviceLocale }),
            formatCents(r.amount, intlTag),
            formatDate(r.dueDate, intlTag),
            device.discreet ?? discreet.value,
          )
          const plaintext = JSON.stringify({
            id: r.id,
            ...(targetVaultId ? { vaultId: targetVaultId } : {}),
            title: msg.title,
            body: msg.body,
            tag: targetVaultId ? `${targetVaultId}:${r.id}` : r.id,
            url: targetUrl,
          })
          try {
            const payload = await encryptWebPushPayload(plaintext, device.p256dh, device.auth)
            encryptedItems.push({
              id: r.id,
              deviceId: device.deviceId,
              fireAt: r.fireAt,
              payload,
            })
          } catch (e) {
            console.warn(`Errore cifratura Web Push per dispositivo ${device.deviceId}`, e)
          }
        }
      }

      const itemsToSend = encryptedItems.slice(0, MAX_SCHEDULE_ITEMS)
      await api.putSchedule(itemsToSend)
      scheduleProblem.value = encryptedItems.length > MAX_SCHEDULE_ITEMS ? 'tooMany' : null
      lastScheduleHash.value = currentHash
      await persistConfig()
    } catch (e) {
      console.warn('Sincronizzazione pianificazione push non riuscita', e)
      scheduleProblem.value = 'failed'
    }
  }

  function syncPushSchedule(force = false): Promise<void> {
    if (!resolvePushApi()) {
      return Promise.resolve()
    }
    if (syncScheduleRunning) {
      syncScheduleAgain = true
      if (force) syncScheduleAgainForce = true
      return syncScheduleRunning
    }
    syncScheduleRunning = (async () => {
      let currentForce = force
      do {
        syncScheduleAgain = false
        isSyncingSchedule.value = true
        try {
          await runSyncPushSchedule(currentForce)
        } finally {
          isSyncingSchedule.value = false
        }
        currentForce = syncScheduleAgainForce
        syncScheduleAgainForce = false
      } while (syncScheduleAgain && Boolean(resolvePushApi()))
    })().finally(() => {
      syncScheduleRunning = null
    })
    return syncScheduleRunning
  }

  let syncDebounceTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleSyncDebounced() {
    clearTimeout(syncDebounceTimer)
    syncDebounceTimer = setTimeout(() => {
      void syncPushSchedule()
    }, SYNC_DEBOUNCE_MS)
  }

  watch(
    [
      () => finance.data.recurringExpenses,
      () => finance.today,
      () => sync.enabled,
      () => enabled.value,
      () => discreet.value,
      () => i18n.global.locale.value,
    ],
    () => {
      if (sync.enabled) {
        scheduleSyncDebounced()
      }
    },
    { deep: true },
  )

  async function checkLocalReminders(): Promise<void> {
    if (!enabled.value || permission.value !== 'granted') return
    if (typeof window === 'undefined' || typeof navigator === 'undefined') return
    try {
      const now = new Date()
      let due = calculateDueLocalReminders(finance.data.recurringExpenses, now, 24)
      // Con la push attiva il promemoria locale è solo un ripiego: niente doppioni finché il server ha tempo di consegnare.
      if (isPushActive.value) {
        const graceLimit = Math.floor(now.getTime() / 1000) - PUSH_GRACE_SECONDS
        due = due.filter((r) => r.fireAt <= graceLimit)
      }
      if (!due.length) return

      const shownKey = notificationShownKey(currentTargetVaultId())
      let shownMap: Record<string, number> = {}
      try {
        shownMap = (await get<Record<string, number>>(shownKey)) || {}
      } catch {
        shownMap = {}
      }

      const unshown = due.filter((r) => !shownMap[r.id])
      if (!unshown.length) return

      const locale = i18n.global.locale.value
      const intlTag = LOCALES.find((l) => l.code === locale)?.intl ?? locale
      const t = i18n.global.t
      const targetVaultId = currentTargetVaultId()
      const targetUrl = notificationTargetUrl(targetVaultId)

      for (const r of unshown) {
        const formattedAmount = formatCents(r.amount, intlTag)
        const formattedDueDate = formatDate(r.dueDate, intlTag)
        const msg = formatReminderMessage(r, t, formattedAmount, formattedDueDate, discreet.value)

        const shown = await showNotificationSafely(msg.title, {
          body: msg.body,
          icon: '/pwa-192x192.png',
          badge: '/badge-96x96.png',
          tag: targetVaultId ? `${targetVaultId}:${r.id}` : r.id,
          data: { url: targetUrl, ...(targetVaultId ? { vaultId: targetVaultId } : {}) },
        })
        if (shown) {
          shownMap[r.id] = Date.now()
        }
      }

      const cutoff = Date.now() - 30 * 86_400 * 1000
      for (const [id, ts] of Object.entries(shownMap)) {
        if (ts < cutoff) delete shownMap[id]
      }
      await set(shownKey, clonePlain(shownMap))
    } catch (e) {
      console.warn('Verifica promemoria locali non riuscita', e)
    }
  }

  async function enable(): Promise<boolean> {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return false
    }

    const result = await Notification.requestPermission()
    permission.value = result
    if (result !== 'granted') {
      return false
    }

    enabled.value = true
    await persistConfig()

    if (sync.enabled) {
      const subscribed = await subscribePush()
      if (subscribed) {
        await syncPushSchedule(true)
      } else {
        await syncPushSchedule(false)
      }
    }

    await checkLocalReminders()
    return true
  }

  async function disable(): Promise<void> {
    enabled.value = false
    pushSubscribed.value = false
    lastScheduleHash.value = null
    await persistConfig()

    const reg = await getServiceWorkerRegistration()
    if (reg && 'pushManager' in reg) {
      try {
        const sub = await reg.pushManager.getSubscription()
        if (sub) {
          await sub.unsubscribe()
        }
      } catch (e) {
        console.warn('Errore durante unsubscribe Web Push', e)
      }
    }

    const pushApiForDisable = resolvePushApi()
    if (pushApiForDisable && deviceId.value) {
      try {
        await pushApiForDisable.deleteSubscription(deviceId.value)
      } catch (e) {
        console.warn('Errore rimozione sottoscrizione dal server', e)
      }
    }
  }

  /**
   * Perché l'ultima notifica di prova non è arrivata, quando lo dice il servizio push: la causa (vedi `pushTestCause`),
   * il motivo testuale del servizio e quale servizio era. Null se l'ultima prova è riuscita o non c'è un motivo da dire.
   */
  const lastTestFailure = ref<{ cause: PushTestCause; status: number; reason?: string; service?: string } | null>(null)

  async function sendTestNotification(): Promise<boolean> {
    lastTestFailure.value = null
    if (permission.value !== 'granted') return false
    testSending.value = true
    try {
      const t = i18n.global.t
      const title = t('notifications.testTitle')
      const body = t('notifications.testBody')

      const apiForTest = resolvePushApi()
      if (apiForTest) {
        try {
          if (enabled.value) {
            const subscribed = await subscribePush()
            if (subscribed) {
              void syncPushSchedule(true)
            }
          }
          const cfg = await apiForTest.getConfig()
          const myDev = cfg.devices.find((d) => d.deviceId === deviceId.value)
          const targetVaultId = currentTargetVaultId()
          if (myDev) {
            const payloadJson = JSON.stringify({
              id: `test-${Date.now()}`,
              ...(targetVaultId ? { vaultId: targetVaultId } : {}),
              title,
              body,
              tag: targetVaultId ? `${targetVaultId}:pocketly-test` : 'pocketly-test',
              url: notificationTargetUrl(targetVaultId),
            })
            const encrypted = await encryptWebPushPayload(payloadJson, myDev.p256dh, myDev.auth)
            const res = await apiForTest.sendTest(deviceId.value, encrypted)
            if (res.status >= 200 && res.status < 300) {
              return true
            }
            // Il servizio push ha rifiutato l'invio o non era raggiungibile: si conserva il perché, per dirlo.
            lastTestFailure.value = {
              cause: pushTestCause(res.status),
              status: res.status,
              reason: res.reason,
              service: pushServiceName(res.service),
            }
            return false
          }
        } catch (serverErr) {
          console.warn('Invio test push via server non riuscito, fallback su notifica locale:', serverErr)
        }
      }

      return await showNotificationSafely(title, {
        body,
        icon: '/pwa-192x192.png',
        badge: '/badge-96x96.png',
        tag: 'pocketly-test',
        data: { url: '/ricorrenti' },
      })
    } catch (e) {
      console.error('Invio notifica di prova fallito', e)
      return false
    } finally {
      testSending.value = false
    }
  }

  async function setDefaultRules(rules: NotificationRule[]): Promise<void> {
    const norm = normalizeNotifications(rules)
    defaultRules.value = norm.length ? norm : [{ ...DEFAULT_NOTIFICATION_RULE }]
    await persistConfig()
  }

  async function setDiscreet(value: boolean): Promise<void> {
    discreet.value = Boolean(value)
    await persistConfig()
    if (sync.enabled) {
      await syncPushSchedule(true)
    }
  }

  // Coordinamento sincronizzazione: riallinea lo scadenzario dopo stato 'synced'
  watch(
    () => sync.status,
    (newStatus, oldStatus) => {
      if (newStatus === 'synced' && oldStatus !== 'synced') {
        void syncPushSchedule()
      }
    },
  )

  let initPromise: Promise<void> | null = null
  let reminderTimer: ReturnType<typeof setInterval> | undefined

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      updatePermission()
      void checkLocalReminders()
      // Il calendario non parte da qui: tornando in primo piano la sincronizzazione scarica prima i dati nuovi,
      // e il watch su sync.status lo invia quando diventa 'synced'. Così non si mandano promemoria di dati vecchi.
    }
  }

  /** Si esegue una volta sola per vault: chiamate ripetute (anche in contemporanea) aspettano la stessa. */
  function init(vaultId: string | null = null): Promise<void> {
    const cleanId = vaultId?.trim() || null
    if (initPromise && activeVaultId.value !== cleanId) {
      initPromise = null
    }
    activeVaultId.value = cleanId
    initPromise ??= load(cleanId)
    return initPromise
  }

  /** Toglie listener e controllo periodico dei promemoria; dopo, `init()` riparte da capo. */
  function cleanup(): void {
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
    clearInterval(reminderTimer)
    reminderTimer = undefined
    clearTimeout(syncDebounceTimer)
    syncDebounceTimer = undefined
    initPromise = null
    activeVaultId.value = null
    ready.value = false
  }

  async function load(vaultId: string | null): Promise<void> {
    updatePermission()

    try {
      let stored = await get<NotificationConfig>(notificationConfigKey(vaultId))
      if (!stored && vaultId) {
        stored = await get<NotificationConfig>(notificationConfigKey(null))
        if (stored) {
          deviceId.value = stored.deviceId || newId()
          enabled.value = Boolean(stored.enabled)
          const norm = normalizeNotifications(stored.defaultRules)
          defaultRules.value = norm.length ? norm : [{ ...DEFAULT_NOTIFICATION_RULE }]
          lastScheduleHash.value = null
          discreet.value = Boolean(stored.discreet)
          await persistConfig()
        }
      }
      if (stored) {
        deviceId.value = stored.deviceId || newId()
        enabled.value = Boolean(stored.enabled)
        const norm = normalizeNotifications(stored.defaultRules)
        defaultRules.value = norm.length ? norm : [{ ...DEFAULT_NOTIFICATION_RULE }]
        lastScheduleHash.value = stored.lastScheduleHash || null
        discreet.value = Boolean(stored.discreet)
      } else {
        deviceId.value = newId()
        enabled.value = false
        defaultRules.value = [{ ...DEFAULT_NOTIFICATION_RULE }]
        lastScheduleHash.value = null
        discreet.value = false
        await persistConfig()
      }
    } catch {
      deviceId.value = newId()
      enabled.value = false
      defaultRules.value = [{ ...DEFAULT_NOTIFICATION_RULE }]
      lastScheduleHash.value = null
      discreet.value = false
    }

    if (permission.value === 'denied' && enabled.value) {
      enabled.value = false
      await persistConfig()
    }

    if (typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window) {
      try {
        const reg = await getServiceWorkerRegistration()
        if (reg && 'pushManager' in reg) {
          const sub = await reg.pushManager.getSubscription()
          pushSubscribed.value = Boolean(sub)
        }
      } catch {
        pushSubscribed.value = false
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    if (typeof window !== 'undefined') {
      reminderTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          void checkLocalReminders()
        }
      }, 60_000)
    }

    void checkLocalReminders()
    if (sync.enabled && sync.status === 'synced') {
      void syncPushSchedule()
    }

    ready.value = true
  }

  /**
   * La sincronizzazione sta per essere scollegata: si tolgono dal server l'iscrizione e il calendario di questo
   * dispositivo, finché la chiave del server è ancora disponibile. Altrimenti il server continuerebbe a mandare
   * promemoria con dati non più aggiornati. Le notifiche locali restano attive.
   */
  async function leaveServer(): Promise<void> {
    const api = resolvePushApi()
    if (api && deviceId.value) {
      try {
        await api.deleteSubscription(deviceId.value)
      } catch (e) {
        console.warn('Rimozione dal server non riuscita', e)
      }
    }
    const reg = await getServiceWorkerRegistration()
    if (reg && 'pushManager' in reg) {
      try {
        await (await reg.pushManager.getSubscription())?.unsubscribe()
      } catch (e) {
        console.warn('Errore durante unsubscribe Web Push', e)
      }
    }
    pushSubscribed.value = false
    scheduleProblem.value = null
    lastScheduleHash.value = null
    await persistConfig()
  }

  /**
   * Il browser ha rinnovato l'iscrizione da solo (evento pushsubscriptionchange nel service worker): si registra la
   * nuova sul server e si rimanda il calendario, che altrimenti resterebbe cifrato con le chiavi vecchie.
   */
  async function onSubscriptionChanged(): Promise<void> {
    if (await subscribePush()) await syncPushSchedule(true)
  }

  return {
    ready,
    onSubscriptionChanged,
    leaveServer,
    scheduleProblem,
    enabled,
    permission,
    deviceId,
    defaultRules,
    lastScheduleHash,
    isSyncingSchedule,
    testSending,
    pushSubscribed,
    isSupported,
    isPushSupported,
    isPushActive,
    isPermissionGranted,
    isIos,
    isStandalone,
    iosInstallRequired,
    mode,
    init,
    cleanup,
    enable,
    disable,
    subscribePush,
    syncPushSchedule,
    checkLocalReminders,
    sendTestNotification,
    lastTestFailure,
    setDefaultRules,
    discreet,
    setDiscreet,
  }
})
