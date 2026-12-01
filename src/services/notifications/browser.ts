import { detectPlatform } from '@/utils/platform'

/**
 * Primitive del browser per le notifiche: cosa è supportato, il service worker, mostrare una notifica e togliere
 * l'iscrizione push. Nessuno stato: lo store `notifications` le coordina.
 */

/** `navigator.standalone` esiste solo in Safari per iOS/iPadOS. */
type NavigatorStandalone = Navigator & { standalone?: boolean }

/** Dove porta il tocco su un promemoria o sulla notifica di prova. */
export const REMINDERS_URL = '/ricorrenti'

/** Opzioni comuni delle notifiche mostrate dall'app (promemoria locali e prova senza server). */
export function notificationOptions(body: string, tag: string): NotificationOptions {
  return {
    body,
    icon: '/pwa-192x192.png',
    badge: '/badge-96x96.png',
    tag,
    data: { url: REMINDERS_URL },
  }
}

export function isNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window
}

/** Service worker e PushManager presenti (senza guardare l'API Notification). */
export function hasPushManager(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window
  )
}

export function isPushSupported(): boolean {
  return isNotificationSupported() && hasPushManager()
}

/** Anche un iPad che si presenta come Mac (`detectPlatform`). */
export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false
  return detectPlatform({ userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints }) === 'ios'
}

export function isStandaloneApp(): boolean {
  if (typeof window === 'undefined') return false
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    // Safari su iPhone/iPad: `navigator.standalone` c'è solo lì e non è nei tipi standard.
    Boolean((navigator as NavigatorStandalone).standalone)
  )
}

/** La registrazione del service worker, o null se non c'è entro `timeoutMs`. */
export async function getServiceWorkerRegistration(timeoutMs = 1500): Promise<ServiceWorkerRegistration | null> {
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

/**
 * Mostra una notifica provando, nell'ordine: la registrazione del service worker, `serviceWorker.ready` e infine
 * `new Notification` (che su Android Chrome non è permesso). True se una delle tre è riuscita.
 */
export async function showNotificationSafely(title: string, options: NotificationOptions): Promise<boolean> {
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

/** Cancella l'iscrizione push del browser, se c'è. Gli errori si annotano e basta. */
export async function unsubscribePush(): Promise<void> {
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
}

/** Due chiavi (es. la VAPID del server e quella dell'iscrizione esistente) sono uguali byte per byte. */
export function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}
