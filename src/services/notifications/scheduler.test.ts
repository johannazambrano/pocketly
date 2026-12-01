import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ScheduledReminder } from '@/domain/notifications'
import type { PushDevicePublicInfo } from './api'

vi.mock('./webpushCrypto', () => ({
  encryptWebPushPayload: vi.fn(async (plaintext: string, p256dh: string) => {
    if (p256dh === 'rotta') throw new Error('chiave non valida')
    return `cifrato(${p256dh}):${plaintext}`
  }),
}))

import { MAX_SCHEDULE_ITEMS, buildEncryptedSchedule, pushPayload, reminderMessage, scheduleHash } from './scheduler'

const t = (key: string, values?: Record<string, unknown>) => `${key} ${JSON.stringify(values ?? {})}`

function reminder(over: Partial<ScheduledReminder> = {}): ScheduledReminder {
  return {
    id: 'e1:2026-12-10:1:09:00',
    expenseId: 'e1',
    expenseName: 'Affitto',
    amount: 45000,
    dueDate: '2026-12-10',
    daysBefore: 1,
    time: '09:00',
    fireAt: 1_765_270_800,
    ...over,
  }
}

const devA: PushDevicePublicInfo = { deviceId: 'a', p256dh: 'pa', auth: 'xa' }
const devB: PushDevicePublicInfo = { deviceId: 'b', p256dh: 'pb', auth: 'xb' }

afterEach(() => {
  vi.restoreAllMocks()
})

describe('reminderMessage', () => {
  it('formatta importo e data nella lingua dell’app', () => {
    const it = reminderMessage(reminder(), 'it', t)
    expect(it.title).toContain('Affitto')
    expect(it.body).toContain('notifications.pushMessage.bodyTomorrow')
    expect(it.body).toContain('450,00')

    const en = reminderMessage(reminder(), 'en', t)
    expect(en.body).toContain('450.00')
  })
})

describe('pushPayload', () => {
  it('porta ai promemoria delle ricorrenti', () => {
    expect(JSON.parse(pushPayload('id1', 'Titolo', 'Testo', 'tag1'))).toEqual({
      id: 'id1',
      title: 'Titolo',
      body: 'Testo',
      tag: 'tag1',
      url: '/ricorrenti',
    })
  })
})

describe('scheduleHash', () => {
  it('non dipende dall’ordine dei dispositivi', () => {
    expect(scheduleHash([reminder()], [devA, devB], 'it')).toBe(scheduleHash([reminder()], [devB, devA], 'it'))
  })

  it('cambia con promemoria, dispositivi o lingua', () => {
    const base = scheduleHash([reminder()], [devA], 'it')
    expect(scheduleHash([reminder({ amount: 46000 })], [devA], 'it')).not.toBe(base)
    expect(scheduleHash([reminder()], [devA, devB], 'it')).not.toBe(base)
    expect(scheduleHash([reminder()], [{ ...devA, p256dh: 'nuova' }], 'it')).not.toBe(base)
    expect(scheduleHash([reminder()], [devA], 'en')).not.toBe(base)
  })
})

describe('buildEncryptedSchedule', () => {
  it('una voce per ogni promemoria e dispositivo', async () => {
    const r2 = reminder({ id: 'e2:2026-12-11:0:09:00', expenseId: 'e2', fireAt: 1_765_357_200 })
    const { items, tooMany } = await buildEncryptedSchedule([reminder(), r2], [devA, devB], 'it', t)
    expect(tooMany).toBe(false)
    expect(items.map((i) => [i.id, i.deviceId])).toEqual([
      [reminder().id, 'a'],
      [reminder().id, 'b'],
      [r2.id, 'a'],
      [r2.id, 'b'],
    ])
    expect(items[0]!.fireAt).toBe(reminder().fireAt)
    expect(items[0]!.payload.startsWith('cifrato(pa):')).toBe(true)
  })

  it('salta il dispositivo che non si riesce a cifrare', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken: PushDevicePublicInfo = { deviceId: 'rotto', p256dh: 'rotta', auth: 'x' }
    const { items } = await buildEncryptedSchedule([reminder()], [devA, broken], 'it', t)
    expect(items.map((i) => i.deviceId)).toEqual(['a'])
    expect(warn).toHaveBeenCalled()
  })

  it(`oltre ${MAX_SCHEDULE_ITEMS} voci tiene le prime e lo segnala`, async () => {
    const many = Array.from({ length: MAX_SCHEDULE_ITEMS + 1 }, (_, i) =>
      reminder({ id: `r${i}`, fireAt: 1_765_270_800 + i }),
    )
    const { items, tooMany } = await buildEncryptedSchedule(many, [devA], 'it', t)
    expect(tooMany).toBe(true)
    expect(items).toHaveLength(MAX_SCHEDULE_ITEMS)
    expect(items.at(-1)!.id).toBe(`r${MAX_SCHEDULE_ITEMS - 1}`)
  })
})
