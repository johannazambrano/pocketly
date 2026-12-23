import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import pushWorkerSrc from '../../public/push-worker.js?raw'
import { createPinia, setActivePinia } from 'pinia'
import { useNotificationsStore } from './notifications'
import { useFinanceStore } from './finance'
import { useSyncStore } from './sync'
import type { NotificationRule } from '@/types/models'
import * as apiModule from '@/services/notifications/api'
import * as webpushCryptoModule from '@/services/notifications/webpushCrypto'
import { bytesToBase64Url } from '@/utils/base64'

const inMemoryIdb = new Map<string, unknown>()

vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => inMemoryIdb.get(key)),
  set: vi.fn(async (key: string, val: unknown) => {
    inMemoryIdb.set(key, val)
  }),
  del: vi.fn(async (key: string) => {
    inMemoryIdb.delete(key)
  }),
}))

describe('useNotificationsStore', () => {
  let showNotificationMock = vi.fn()
  let mockNotification: any

  beforeEach(() => {
    vi.unstubAllGlobals()
    setActivePinia(createPinia())
    inMemoryIdb.clear()
    vi.restoreAllMocks()

    showNotificationMock = vi.fn()
    mockNotification = Object.assign(
      function (_title: string, _options?: unknown) {
        showNotificationMock(_title, _options)
      },
      {
        permission: 'default',
        requestPermission: vi.fn(async () => 'granted'),
      },
    )

    const mockDoc = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      visibilityState: 'visible',
    }

    const mockWin = {
      Notification: mockNotification,
      matchMedia: vi.fn(() => ({ matches: false })),
    }

    vi.stubGlobal('document', mockDoc)
    vi.stubGlobal('window', mockWin)
    vi.stubGlobal('Notification', mockNotification)
  })

  afterEach(() => {
    useNotificationsStore().cleanup()
    useFinanceStore().dispose()
  })

  it('inizializza con regole predefinite e id dispositivo univoco se idb è vuoto', async () => {
    const store = useNotificationsStore()
    await store.init()

    expect(store.ready).toBe(true)
    expect(store.enabled).toBe(false)
    expect(store.deviceId).toMatch(/^[0-9a-f-]{36}$/)
    expect(store.defaultRules).toEqual([{ daysBefore: 1, time: '09:00' }])
  })

  it('init si esegue una volta sola e cleanup toglie listener e controllo periodico', async () => {
    const intervalSpy = vi.spyOn(globalThis, 'setInterval')
    const clearSpy = vi.spyOn(globalThis, 'clearInterval')
    const store = useNotificationsStore()
    await Promise.all([store.init(), store.init()])
    await store.init()
    expect(document.addEventListener).toHaveBeenCalledTimes(1)
    expect(intervalSpy).toHaveBeenCalledTimes(1)

    store.cleanup()
    const handler = vi.mocked(document.addEventListener).mock.calls[0]![1]
    expect(document.removeEventListener).toHaveBeenCalledWith('visibilitychange', handler)
    expect(clearSpy).toHaveBeenCalledWith(intervalSpy.mock.results[0]!.value)
    expect(store.ready).toBe(false)
  })

  it('riconosce iPhone e anche iPad che si presenta come Mac', () => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', maxTouchPoints: 5 })
    expect(useNotificationsStore().isIos).toBe(true)
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15', maxTouchPoints: 0 })
    expect(useNotificationsStore().isIos).toBe(false)
  })

  it('carica la configurazione salvata in IndexedDB', async () => {
    inMemoryIdb.set('notification-config', {
      deviceId: 'dev-12345',
      enabled: true,
      defaultRules: [{ daysBefore: 3, time: '10:00' }],
      lastScheduleHash: 'hash-abc',
    })

    const store = useNotificationsStore()
    await store.init()

    expect(store.deviceId).toBe('dev-12345')
    expect(store.enabled).toBe(true)
    expect(store.defaultRules).toEqual([{ daysBefore: 3, time: '10:00' }])
    expect(store.lastScheduleHash).toBe('hash-abc')
  })

  it('consente di aggiornare le regole predefinite normalizzandole', async () => {
    const store = useNotificationsStore()
    await store.init()

    const raw: NotificationRule[] = [
      { daysBefore: 0, time: '09:00' },
      { daysBefore: 7, time: '08:00' },
    ]
    await store.setDefaultRules(raw)
    // Devono essere ordinate canonicamente per daysBefore decrescente
    expect(store.defaultRules).toEqual([
      { daysBefore: 7, time: '08:00' },
      { daysBefore: 0, time: '09:00' },
    ])
  })

  it('calcola correttamente la modalità in base a permessi e sincronizzazione', async () => {
    const store = useNotificationsStore()
    const sync = useSyncStore()
    await sync.init()
    await store.init()

    expect(store.mode).toBe('disabled')

    // Attivazione con permesso concesso
    await store.enable()
    expect(store.enabled).toBe(true)
    expect(store.mode).toBe('local') // Senza sync attiva, modalità locale

    // Se la sincronizzazione viene collegata -> modalità push
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-key',
      key: {} as any,
      state: { version: 1, base: null, snapshot: {} as any },
    })
    await sync.init()
    expect(sync.enabled).toBe(true)
    expect(store.mode).toBe('push')
  })

  it('rifiuta l’attivazione se i permessi vengono negati', async () => {
    mockNotification.permission = 'default'
    mockNotification.requestPermission = vi.fn(async () => 'denied')

    const store = useNotificationsStore()
    await store.init()

    const ok = await store.enable()
    expect(ok).toBe(false)
    expect(store.enabled).toBe(false)
    expect(store.permission).toBe('denied')
  })

  it('disattiva correttamente le notifiche', async () => {
    mockNotification.permission = 'default'
    mockNotification.requestPermission = vi.fn(async () => 'granted')

    const store = useNotificationsStore()
    await store.init()
    await store.enable()
    expect(store.enabled).toBe(true)

    await store.disable()
    expect(store.enabled).toBe(false)
    expect(store.lastScheduleHash).toBeNull()
  })

  it('rileva promemoria locali dovuti e li segna come mostrati in IndexedDB', async () => {
    const finance = useFinanceStore()
    await finance.init('it')

    // Aggiunge una spesa ricorrente con scadenza per cui il promemoria è già maturato
    const now = new Date()
    // Data di oggi in formato ISO
    const y = now.getFullYear()
    const m = String(now.getMonth() + 1).padStart(2, '0')
    const d = String(now.getDate()).padStart(2, '0')
    const todayIso = `${y}-${m}-${d}`

    finance.saveRecurring({
      name: 'Internet Fibra',
      amount: 2999,
      frequency: 'monthly',
      startDate: todayIso,
      endDate: null,
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notifications: [{ daysBefore: 0, time: '00:00' }], // Promemoria a mezzanotte del giorno stesso -> già scattato
    })
    vi.stubGlobal('Notification', Object.assign(
      function (_title: string, _options?: unknown) {
        showNotificationMock(_title, _options)
      },
      {
        permission: 'granted',
        requestPermission: vi.fn(async () => 'granted'),
      },
    ))

    const store = useNotificationsStore()
    await store.init()
    await store.enable()

    await store.checkLocalReminders()

    const shown = (inMemoryIdb.get('notifications-shown') as Record<string, number>) || {}
    const expectedId = `${finance.data.recurringExpenses[0]!.id}:${todayIso}:0:00:00`
    expect(shown[expectedId]).toBeDefined()

    // Se invocato una seconda volta, il promemoria è già in shown e non viene rimostrato
    showNotificationMock.mockClear()
    await store.checkLocalReminders()
    expect(showNotificationMock).not.toHaveBeenCalled()
  })

  it('sincronizza la pianificazione push sul server per i dispositivi remoti anche se locale non è attivo', async () => {
    const finance = useFinanceStore()
    await finance.init('it')

    const futureDue = '2030-05-15'
    finance.saveRecurring({
      name: 'Assicurazione Auto',
      amount: 45000,
      frequency: 'annual',
      startDate: futureDue,
      endDate: null,
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notifications: [{ daysBefore: 7, time: '09:00' }],
    })

    const sync = useSyncStore()
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-sync-key-which-is-long-enough',
      key: {} as any,
      state: { version: 1, base: null, snapshot: {} as any },
    })
    await sync.init()

    const uaKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const uaPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey))
    const authBytes = crypto.getRandomValues(new Uint8Array(16))
    const p256dh = bytesToBase64Url(uaPubBytes)
    const auth = bytesToBase64Url(authBytes)

    const putScheduleMock = vi.fn(async () => ({ scheduled: 1 }))
    vi.spyOn(apiModule, 'createPushApi').mockReturnValue({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: p256dh,
        devices: [
          {
            deviceId: 'remote-phone-id',
            p256dh,
            auth,
          },
        ],
      })),
      putSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      putSchedule: putScheduleMock,
      sendTest: vi.fn(),
    })

    const store = useNotificationsStore()
    await store.init()
    expect(store.enabled).toBe(false) // Notifiche locali non abilitate su questo PC

    await store.syncPushSchedule(true)
    // Nonostante enabled sia false su questo dispositivo, ha inviato la pianificazione cifrata per il telefono remoto
    expect(putScheduleMock).toHaveBeenCalledTimes(1)
    expect(store.lastScheduleHash).toBeTruthy()
  })

  it('segnala errore se sendTest fallisce sul server push', async () => {
    mockNotification.permission = 'granted'
    const sync = useSyncStore()
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-sync-key-which-is-long-enough',
      key: {} as any,
      state: { version: 1, base: null, snapshot: {} as any },
    })
    await sync.init()

    const uaKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const uaPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey))
    const authBytes = crypto.getRandomValues(new Uint8Array(16))
    const p256dh = bytesToBase64Url(uaPubBytes)
    const auth = bytesToBase64Url(authBytes)

    vi.spyOn(apiModule, 'createPushApi').mockReturnValue({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: p256dh,
        devices: [
          {
            deviceId: 'test-device-id',
            p256dh,
            auth,
          },
        ],
      })),
      putSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      putSchedule: vi.fn(),
      sendTest: vi.fn(async () => ({ status: 410 })), // 410 Gone dal push gateway
    })

    const store = useNotificationsStore()
    await store.init()
    store.deviceId = 'test-device-id'

    const success = await store.sendTestNotification()
    expect(success).toBe(false)
    // Il perché resta disponibile per spiegarlo: 410 = iscrizione scaduta.
    expect(store.lastTestFailure).toMatchObject({ cause: 'expired', status: 410 })
  })

  /**
   * Con la push attiva il promemoria locale è un ripiego: aspetta 10 minuti, poi compare solo se la push non è arrivata.
   * L'orologio è fermo alle 12:00 di un giorno fisso, così l'ora del promemoria decide se il margine è passato.
   */
  async function setupPushActive(time: string) {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 10, 10, 12, 0, 0))
    const finance = useFinanceStore()
    await finance.init('it')

    finance.saveRecurring({
      name: 'Internet Casa',
      amount: 2999,
      frequency: 'monthly',
      startDate: '2026-11-10',
      endDate: null,
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notifications: [{ daysBefore: 0, time }],
    })

    const store = useNotificationsStore()
    await store.init()
    await store.enable()

    // Simula modalità push attiva
    const sync = useSyncStore()
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-key',
      key: {} as any,
      state: { version: 1, base: null, snapshot: {} as any },
    })
    await sync.init()
    store.pushSubscribed = true

    // Simula supporto ServiceWorker e PushManager
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn(async () => null),
      },
    })
    const win = window as any
    win.PushManager = class {}

    expect(store.isPushActive).toBe(true)
    // enable() controlla subito i promemoria in modalità locale (la push non era ancora attiva): si riparte da zero.
    inMemoryIdb.delete('notifications-shown')
    showNotificationMock.mockClear()
    const reminderId = `${finance.data.recurringExpenses[0]!.id}:2026-11-10:0:${time}`
    return { store, reminderId }
  }

  it('con la push attiva lascia al server 10 minuti prima del promemoria locale', async () => {
    try {
      const { store, reminderId } = await setupPushActive('11:55')
      await store.checkLocalReminders()
      const shown = (inMemoryIdb.get('notifications-shown') as Record<string, number> | undefined) ?? {}
      expect(shown[reminderId]).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('con la push attiva mostra il promemoria locale se la push non è arrivata', async () => {
    try {
      const { store, reminderId } = await setupPushActive('11:30')
      await store.checkLocalReminders()
      // Il promemoria risulta mostrato dall'app: la mappa lo registra solo quando la notifica è andata a buon fine.
      const shown = (inMemoryIdb.get('notifications-shown') as Record<string, number> | undefined) ?? {}
      expect(shown[reminderId]).toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('con la push attiva non ripete un promemoria già mostrato dalla push', async () => {
    try {
      const { store, reminderId } = await setupPushActive('11:30')
      // La push l'ha già mostrato (il push-worker scrive la stessa mappa): l'app non lo ripete.
      inMemoryIdb.set('notifications-shown', { [reminderId]: 1 })
      await store.checkLocalReminders()
      const shown = inMemoryIdb.get('notifications-shown') as Record<string, number>
      expect(shown[reminderId]).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('accoda richieste concorrenti di syncPushSchedule con il flag syncAgain', async () => {
    const sync = useSyncStore()
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-sync-key-which-is-long-enough',
      key: {} as any,
      state: { version: 1, base: null, snapshot: {} as any },
    })
    await sync.init()

    let callCount = 0
    const putScheduleMock = vi.fn(async () => {
      callCount++
      // Ritardo artificiale per simulare una chiamata in corso
      await new Promise((r) => setTimeout(r, 50))
      return { scheduled: 1 }
    })

    vi.spyOn(apiModule, 'createPushApi').mockReturnValue({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: 'test-key',
        devices: [{ deviceId: 'dev-1', p256dh: 'p1', auth: 'a1' }],
      })),
      putSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      putSchedule: putScheduleMock,
      sendTest: vi.fn(),
    })

    const store = useNotificationsStore()
    await store.init()

    // Lancia due chiamate in parallelo con force: true
    const p1 = store.syncPushSchedule(true)
    const p2 = store.syncPushSchedule(true)
    await Promise.all([p1, p2])

    // Entrambe sono state completate senza errori e putSchedule è stato eseguito
    expect(putScheduleMock).toHaveBeenCalled()
  })

  it('include le credenziali crittografiche nell hash della pianificazione', async () => {
    const finance = useFinanceStore()
    await finance.init('it')

    const sync = useSyncStore()
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-sync-key-which-is-long-enough',
      key: {} as any,
      state: { version: 1, base: null, snapshot: {} as any },
    })
    await sync.init()

    let deviceP256dh = 'initial-p256dh'
    const putScheduleMock = vi.fn(async () => ({ scheduled: 1 }))
    vi.spyOn(apiModule, 'createPushApi').mockImplementation(() => ({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: 'test-key',
        devices: [{ deviceId: 'dev-1', p256dh: deviceP256dh, auth: 'a1' }],
      })),
      putSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      putSchedule: putScheduleMock,
      sendTest: vi.fn(),
    }))

    const store = useNotificationsStore()
    await store.init()

    // Primo invio
    await store.syncPushSchedule(false)
    const firstHash = store.lastScheduleHash
    expect(firstHash).toBeTruthy()

    // Se cambiano le credenziali crittografiche del dispositivo sul server (stesso deviceId)
    deviceP256dh = 'rotated-p256dh'
    await store.syncPushSchedule(false)
    const secondHash = store.lastScheduleHash
    expect(secondHash).toBeTruthy()
    expect(secondHash).not.toBe(firstHash)
  })

  it('gestisce con successo lerrore Illegal constructor di new Notification', async () => {
    // Simula Android Chrome dove new Notification() solleva Illegal constructor
    vi.stubGlobal(
      'Notification',
      Object.assign(
        function () {
          throw new TypeError("Failed to construct 'Notification': Illegal constructor.")
        },
        {
          permission: 'granted',
          requestPermission: vi.fn(async () => 'granted'),
        },
      ),
    )

    const store = useNotificationsStore()
    await store.init()

    // sendTestNotification non deve lanciare eccezioni non gestite
    const result = await store.sendTestNotification()
    expect(result).toBe(false)
  })

  it('su Android Chrome usa ServiceWorkerRegistration.showNotification con successo', async () => {
    const swShowNotification = vi.fn(async () => undefined)
    vi.stubGlobal('navigator', {
      serviceWorker: {
        getRegistration: vi.fn(async () => ({
          showNotification: swShowNotification,
        })),
      },
    })
    vi.stubGlobal(
      'Notification',
      Object.assign(
        function () {
          throw new TypeError("Failed to construct 'Notification': Illegal constructor.")
        },
        {
          permission: 'granted',
          requestPermission: vi.fn(async () => 'granted'),
        },
      ),
    )

    const store = useNotificationsStore()
    await store.init()

    const result = await store.sendTestNotification()
    expect(result).toBe(true)
    expect(swShowNotification).toHaveBeenCalledWith(
      expect.stringContaining('Pocketly'),
      expect.objectContaining({
        badge: '/badge-96x96.png',
        icon: '/pwa-192x192.png',
      }),
    )
  })

  it('non marca come mostrato un promemoria locale se la notifica non puo essere visualizzata', async () => {
    const finance = useFinanceStore()
    await finance.init('it')

    const now = new Date()
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

    finance.saveRecurring({
      name: 'Internet Casa',
      amount: 2999,
      frequency: 'monthly',
      startDate: todayIso,
      endDate: null,
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notifications: [{ daysBefore: 0, time: '00:00' }],
    })

    // new Notification lancia errore e nessun service worker attivo
    vi.stubGlobal(
      'Notification',
      Object.assign(
        function () {
          throw new TypeError("Failed to construct 'Notification': Illegal constructor.")
        },
        {
          permission: 'granted',
          requestPermission: vi.fn(async () => 'granted'),
        },
      ),
    )

    const store = useNotificationsStore()
    await store.init()
    store.enabled = true
    store.permission = 'granted'

    await store.checkLocalReminders()
    const shown = (inMemoryIdb.get('notifications-shown') as Record<string, number>) || {}
    // Poiché showNotificationSafely è fallito, non deve marcare come mostrato
    expect(Object.keys(shown).length).toBe(0)
  })

  it('modalità discreta: persiste la scelta, nasconde importi e nomi nei promemoria locali e ri-cifra il calendario push', async () => {
    const finance = useFinanceStore()
    await finance.init('it')

    const now = new Date()
    const todayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    const inFiveDays = new Date(now.getTime() + 5 * 86_400 * 1000)
    const futureIso = `${inFiveDays.getFullYear()}-${String(inFiveDays.getMonth() + 1).padStart(2, '0')}-${String(inFiveDays.getDate()).padStart(2, '0')}`

    // Spesa maturata oggi per verificare checkLocalReminders()
    finance.saveRecurring({
      name: 'Abbonamento Riservato',
      amount: 1999,
      frequency: 'monthly',
      startDate: todayIso,
      endDate: null,
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notifications: [{ daysBefore: 0, time: '00:00' }],
    })
    // Spesa futura entro 60 giorni per verificare encryptWebPushPayload()
    finance.saveRecurring({
      name: 'Visita Medica Privata',
      amount: 12000,
      frequency: 'annual',
      startDate: futureIso,
      endDate: null,
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notifications: [{ daysBefore: 1, time: '09:00' }],
    })
    await finance.flush()

    const sync = useSyncStore()
    inMemoryIdb.set('sync-config', {
      serverKey: 'test-sync-key-which-is-long-enough',
      key: {} as any,
      state: { version: 1, base: finance.data, lastSyncedAt: '2026-12-01T00:00:00Z' },
    })
    await sync.init()

    const uaKeyPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const uaPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey))
    const p256dh = bytesToBase64Url(uaPubBytes)
    const auth = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16)))
    const putScheduleMock = vi.fn(async () => ({ scheduled: 1 }))

    vi.spyOn(apiModule, 'createPushApi').mockReturnValue({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: p256dh,
        devices: [{ deviceId: 'phone-1', p256dh, auth }],
      })),
      putSubscription: vi.fn(),
      deleteSubscription: vi.fn(),
      putSchedule: putScheduleMock,
      sendTest: vi.fn(),
    })
    const encryptSpy = vi.spyOn(webpushCryptoModule, 'encryptWebPushPayload')

    const store = useNotificationsStore()
    await store.init()
    expect(store.discreet).toBe(false)

    await store.setDiscreet(true)
    expect(store.discreet).toBe(true)
    expect(putScheduleMock).toHaveBeenCalledTimes(1)
    expect(encryptSpy).toHaveBeenCalled()
    for (const call of encryptSpy.mock.calls) {
      const payload = JSON.parse(call[0]) as { title: string; body: string }
      expect(payload.title).not.toContain('Visita Medica Privata')
      expect(payload.body).not.toContain('Visita Medica Privata')
      expect(payload.body).not.toContain('Abbonamento Riservato')
      expect(payload.body).not.toContain('120')
      expect(payload.body).not.toContain('19,99')
    }

    // Verifica persistenza tra riavvii dello store
    store.cleanup()
    setActivePinia(createPinia())
    const finance2 = useFinanceStore()
    await finance2.init('it')
    const store2 = useNotificationsStore()
    await store2.init()
    expect(store2.discreet).toBe(true)

    // Verifica notifica locale discreta
    mockNotification.permission = 'granted'
    store2.enabled = true
    store2.permission = 'granted'
    inMemoryIdb.delete('notifications-shown')
    showNotificationMock.mockClear()
    await store2.checkLocalReminders()

    expect(showNotificationMock).toHaveBeenCalled()
    const [title, opts] = showNotificationMock.mock.calls[0]! as [string, { body: string }]
    expect(title).toBe('Pocketly')
    expect(opts.body).not.toContain('Abbonamento Riservato')
    expect(opts.body).not.toContain('19,99')
  })

  it('usa createVaultPushApi (/api/vaults/{vaultId}/push/*) quando sync è in modalità account', async () => {
    const vaultGetConfigMock = vi.fn(async () => ({
      vapidPublicKey: bytesToBase64Url(new Uint8Array(65).fill(1)),
      devices: [{ deviceId: 'dev-acc-1', p256dh: 'k1', auth: 'a1' }],
    }))
    const vaultPutScheduleMock = vi.fn(async () => ({ scheduled: 0 }))
    const vaultDeleteSubMock = vi.fn(async () => {})
    const vaultSendTestMock = vi.fn(async () => ({ status: 201 }))

    const vaultSpy = vi.spyOn(apiModule, 'createVaultPushApi').mockReturnValue({
      getConfig: vaultGetConfigMock,
      putSubscription: vi.fn(async () => {}),
      deleteSubscription: vaultDeleteSubMock,
      putSchedule: vaultPutScheduleMock,
      sendTest: vaultSendTestMock,
    })
    const legacySpy = vi.spyOn(apiModule, 'createPushApi')
    vi.spyOn(webpushCryptoModule, 'encryptWebPushPayload').mockResolvedValue('enc-payload')

    const sync = useSyncStore()
    const vaultDek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    inMemoryIdb.set('sync-config', {
      mode: 'account',
      vaultId: 'vault-xyz',
      keyVersion: 1,
      vaultDek,
      state: { version: 1, base: {} as any, lastSyncedAt: '2026-12-01T10:00:00Z' },
    })
    await sync.init()
    expect(sync.isAccountMode).toBe(true)

    const store = useNotificationsStore()
    inMemoryIdb.set('notification-config', {
      deviceId: 'dev-acc-1',
      enabled: true,
      defaultRules: [{ daysBefore: 1, time: '09:00' }],
    })
    mockNotification.permission = 'granted'
    await store.init()

    const ok = await store.sendTestNotification()
    expect(ok).toBe(true)
    expect(vaultSpy).toHaveBeenCalledWith('vault-xyz', expect.any(Function))
    expect(vaultSendTestMock).toHaveBeenCalledTimes(1)
    expect(legacySpy).not.toHaveBeenCalled()

    await store.leaveServer()
    expect(vaultDeleteSubMock).toHaveBeenCalledWith('dev-acc-1')
  })

  it('isola notifiche e push-worker.js (notifications-shown:<vaultId>, tag e safeAppPath) per archivio', async () => {
    const sync = useSyncStore()
    const finance = useFinanceStore()
    const vaultDek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    inMemoryIdb.set('sync-config:v-casa', {
      mode: 'account',
      vaultId: 'v-casa',
      keyVersion: 1,
      vaultDek,
      state: { version: 1, base: {} as any, lastSyncedAt: '2026-12-02T10:00:00Z' },
    })
    await finance.init('it', 'v-casa')
    await sync.init('v-casa')

    const store = useNotificationsStore()
    mockNotification.permission = 'granted'
    await store.init('v-casa')
    await store.setDiscreet(false)
    expect(inMemoryIdb.get('notification-config:v-casa')).toBeDefined()
    expect(inMemoryIdb.get('notification-config')).toBeUndefined()

    const vaultSendTestMock = vi.fn(async () => ({ status: 201 }))
    const encryptedPayloads: string[] = []
    vi.spyOn(apiModule, 'createVaultPushApi').mockReturnValue({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: bytesToBase64Url(new Uint8Array(65).fill(1)),
        devices: [{ deviceId: store.deviceId, p256dh: 'k', auth: 'a' }],
      })),
      putSubscription: vi.fn(async () => {}),
      deleteSubscription: vi.fn(async () => {}),
      putSchedule: vi.fn(async () => ({ scheduled: 0 })),
      sendTest: vaultSendTestMock,
    })
    vi.spyOn(webpushCryptoModule, 'encryptWebPushPayload').mockImplementation(async (plain) => {
      encryptedPayloads.push(plain)
      return 'enc'
    })

    expect(await store.sendTestNotification()).toBe(true)
    const sentPayload = JSON.parse(encryptedPayloads[0]!)
    expect(sentPayload.vaultId).toBe('v-casa')
    expect(sentPayload.tag).toBe('v-casa:pocketly-test')
    expect(sentPayload.url).toBe('/ricorrenti?vault=v-casa')

    // Verifica isolamento diretto in public/push-worker.js
    const workerSrc = pushWorkerSrc
    const listeners = new Map<string, (ev: any) => void>()
    const shownNotifications: Array<{ title: string; options: any }> = []
    const clientMessages: unknown[] = []
    const workerKv = new Map<string, any>()

    const fakeIndexedDb = {
      databases: async () => [{ name: 'keyval-store' }],
      open: () => {
        const req: any = { result: null }
        queueMicrotask(() => {
          req.result = {
            objectStoreNames: { contains: () => true },
            close: () => {},
            transaction: () => {
              const tx: any = { oncomplete: null, onerror: null }
              tx.objectStore = () => ({
                get: (k: string) => {
                  const gr: any = { result: workerKv.get(k), onsuccess: null }
                  queueMicrotask(() => {
                    gr.onsuccess?.()
                    queueMicrotask(() => tx.oncomplete?.())
                  })
                  return gr
                },
                put: (val: any, k: string) => {
                  workerKv.set(k, val)
                },
              })
              return tx
            },
          }
          req.onsuccess?.()
        })
        return req
      },
    }

    const fakeSelf: any = {
      location: { origin: 'https://pocketly.example' },
      addEventListener: (type: string, cb: (ev: any) => void) => listeners.set(type, cb),
      registration: {
        showNotification: vi.fn(async (title: string, options: any) => {
          shownNotifications.push({ title, options })
        }),
      },
      clients: {
        matchAll: vi.fn(async () => [
          {
            focused: true,
            focus: vi.fn(async () => {}),
            postMessage: (msg: unknown) => clientMessages.push(msg),
          },
        ]),
        openWindow: vi.fn(async () => {}),
      },
    }

    new Function('self', 'indexedDB', workerSrc)(fakeSelf, fakeIndexedDb)

    const waits: Promise<unknown>[] = []
    listeners.get('push')?.({
      data: {
        json: () => ({
          id: 'rem-casa-1',
          vaultId: 'v-casa',
          title: 'Affitto',
          body: 'Scade domani',
          url: '/ricorrenti?vault=v-casa',
        }),
      },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
    })
    await Promise.all(waits)

    expect(workerKv.get('notifications-shown:v-casa')).toHaveProperty('rem-casa-1')
    expect(workerKv.get('notifications-shown')).toBeUndefined()
    expect(shownNotifications[0]!.options.tag).toBe('v-casa:pocketly-reminder')

    // Verifica blocco URL malevoli con safeAppPath e propagazione vaultId al click
    const clickWaits: Promise<unknown>[] = []
    listeners.get('notificationclick')?.({
      notification: {
        close: () => {},
        data: { url: '//evil.example/phish', vaultId: 'v-casa' },
      },
      waitUntil: (p: Promise<unknown>) => clickWaits.push(p),
    })
    await Promise.all(clickWaits)
    expect(clientMessages[0]).toEqual({
      type: 'POCKETLY_NAVIGATE',
      url: '/ricorrenti',
      vaultId: 'v-casa',
    })
  })


  it('compone ogni notifica con le preferenze del dispositivo che la riceve', async () => {
    const sync = useSyncStore()
    const finance = useFinanceStore()
    const vaultDek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    inMemoryIdb.set('sync-config:v-casa', {
      mode: 'account',
      vaultId: 'v-casa',
      keyVersion: 1,
      vaultDek,
      state: { version: 1, base: {} as any, lastSyncedAt: '2026-12-02T10:00:00Z' },
    })
    await finance.init('it', 'v-casa')
    await sync.init('v-casa')
    finance.saveRecurring({
      name: 'Affitto riservato',
      amount: 90000,
      frequency: 'monthly',
      startDate: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10),
      categoryId: finance.data.categories[0]!.id,
      paymentMethodId: finance.data.paymentMethods[0]!.id,
      notes: '',
      notifications: [{ daysBefore: 1, time: '09:00' }],
    } as any)

    const payloads = new Map<string, string[]>()
    vi.spyOn(webpushCryptoModule, 'encryptWebPushPayload').mockImplementation(async (plain, p256dh) => {
      payloads.set(p256dh, [...(payloads.get(p256dh) ?? []), plain])
      return 'enc'
    })
    vi.spyOn(apiModule, 'createVaultPushApi').mockReturnValue({
      getConfig: vi.fn(async () => ({
        vapidPublicKey: bytesToBase64Url(new Uint8Array(65).fill(1)),
        devices: [
          { deviceId: 'dev-mio', p256dh: 'mio', auth: 'a', discreet: false, locale: 'it' },
          { deviceId: 'dev-altrui', p256dh: 'altrui', auth: 'a', discreet: true, locale: 'en' },
        ],
      })),
      putSubscription: vi.fn(async () => {}),
      deleteSubscription: vi.fn(async () => {}),
      putSchedule: vi.fn(async () => ({ scheduled: 0 })),
      sendTest: vi.fn(async () => ({ status: 201 })),
    })

    const store = useNotificationsStore()
    await store.init('v-casa')
    await store.syncPushSchedule(true)

    expect(payloads.get('mio')!.join()).toContain('Affitto riservato')
    const altrui = payloads.get('altrui')!.join()
    expect(altrui).not.toContain('Affitto riservato')
    expect(altrui).not.toContain('900')
  })
})
