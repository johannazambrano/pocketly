import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isNotificationSupported,
  isPushSupported,
  notificationOptions,
  sameKey,
  showNotificationSafely,
  unsubscribePush,
} from './browser'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('sameKey', () => {
  it('confronta le chiavi byte per byte', () => {
    expect(sameKey(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 3]))).toBe(true)
    expect(sameKey(new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4]))).toBe(false)
    expect(sameKey(new Uint8Array([1, 2]), new Uint8Array([1, 2, 3]))).toBe(false)
  })
})

describe('notificationOptions', () => {
  it('usa icona, badge e indirizzo dei promemoria', () => {
    expect(notificationOptions('Testo', 'tag-1')).toEqual({
      body: 'Testo',
      icon: '/pwa-192x192.png',
      badge: '/badge-96x96.png',
      tag: 'tag-1',
      data: { url: '/ricorrenti' },
    })
  })
})

describe('supporto del browser', () => {
  it('senza window non c’è niente', () => {
    vi.stubGlobal('window', undefined)
    expect(isNotificationSupported()).toBe(false)
    expect(isPushSupported()).toBe(false)
  })

  it('le notifiche push vogliono Notification, service worker e PushManager', () => {
    vi.stubGlobal('window', { Notification: {}, PushManager: {} })
    vi.stubGlobal('navigator', { serviceWorker: {} })
    expect(isPushSupported()).toBe(true)

    vi.stubGlobal('window', { Notification: {} })
    expect(isNotificationSupported()).toBe(true)
    expect(isPushSupported()).toBe(false)
  })
})

describe('showNotificationSafely', () => {
  it('passa dal service worker quando c’è', async () => {
    const showNotification = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: vi.fn().mockResolvedValue({ showNotification }) } })
    expect(await showNotificationSafely('Titolo', { body: 'x' })).toBe(true)
    expect(showNotification).toHaveBeenCalledWith('Titolo', { body: 'x' })
  })

  it('senza service worker ripiega su new Notification', async () => {
    const ctor = vi.fn()
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('Notification', ctor)
    expect(await showNotificationSafely('Titolo', { body: 'x' })).toBe(true)
    expect(ctor).toHaveBeenCalledWith('Titolo', { body: 'x' })
  })

  it('false se nessuna strada funziona', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('navigator', {})
    vi.stubGlobal('Notification', vi.fn(() => {
      throw new TypeError('Illegal constructor')
    }))
    expect(await showNotificationSafely('Titolo', {})).toBe(false)
  })
})

describe('unsubscribePush', () => {
  it('cancella l’iscrizione del browser se c’è', async () => {
    const unsubscribe = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn().mockResolvedValue({
          pushManager: { getSubscription: vi.fn().mockResolvedValue({ unsubscribe }) },
        }),
      },
    })
    await unsubscribePush()
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('un errore non blocca: si annota e basta', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn().mockResolvedValue({
          pushManager: { getSubscription: vi.fn().mockRejectedValue(new Error('no')) },
        }),
      },
    })
    await expect(unsubscribePush()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalled()
  })
})
