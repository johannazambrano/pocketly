import { describe, expect, it } from 'vitest'
import { createDefaultData } from '@/domain/defaults'
import type { LastBackup } from '@/types/models'
import { addDays, daysSince, hasUserData, isReminderDue, newestBackup, plausibleBackup, REMINDER_DAYS, type BackupMeta } from './backupReminder'

const NOW = new Date('2026-10-12T10:00:00.000Z')
const ago = (days: number) => addDays(NOW, -days).toISOString()

const meta = (over: Partial<BackupMeta> = {}): BackupMeta => ({
  startedAt: ago(30),
  snoozedUntil: null,
  deviceId: 'qui',
  ...over,
})
const last = (days = 10, hash = 'vecchio'): LastBackup => ({ at: ago(days), hash, deviceId: 'altrove', deviceName: 'PC' })

describe('daysSince', () => {
  it('conta i giorni interi', () => {
    expect(daysSince(ago(0), NOW)).toBe(0)
    expect(daysSince(ago(3.5), NOW)).toBe(3)
    expect(daysSince(ago(10), NOW)).toBe(10)
  })
  it('non va sotto zero e tollera date non valide', () => {
    expect(daysSince(addDays(NOW, 2).toISOString(), NOW)).toBe(0)
    expect(daysSince('boh', NOW)).toBe(0)
  })
})

describe('hasUserData', () => {
  it('le sole categorie predefinite non contano', () => {
    expect(hasUserData(createDefaultData('it'))).toBe(false)
  })

  it('gli inserimenti rapidi contano come dati utente', () => {
    const data = createDefaultData('it')
    data.quickExpenses.push({ id: 'q-1', name: 'Caffè', amount: 120, categoryId: data.categories[0]!.id, paymentMethodId: data.paymentMethods[0]!.id, notes: '' })
    expect(hasUserData(data)).toBe(true)
  })

  it('i salvadanai contano come dati utente', () => {
    const data = createDefaultData('it')
    data.savingsGoals.push({
      id: 'g-1',
      name: 'Vacanze',
      targetAmount: 50000,
      targetDate: '2026-12-31',
    })
    expect(hasUserData(data)).toBe(true)
  })
})

describe('isReminderDue', () => {
  it('scatta dopo i giorni previsti se i dati sono cambiati, anche se il backup è di un altro dispositivo', () => {
    expect(isReminderDue(meta(), last(REMINDER_DAYS), 'nuovo', true, NOW)).toBe(true)
    expect(isReminderDue(meta(), last(REMINDER_DAYS - 1), 'nuovo', true, NOW)).toBe(false)
  })
  it('non scatta se non c’è nulla di nuovo da salvare', () => {
    expect(isReminderDue(meta(), last(10, 'uguale'), 'uguale', true, NOW)).toBe(false)
  })
  it('non scatta se non ci sono dati inseriti', () => {
    expect(isReminderDue(meta(), last(), 'nuovo', false, NOW)).toBe(false)
  })
  it('senza backup parte dal primo avvio', () => {
    expect(isReminderDue(meta({ startedAt: ago(2) }), null, 'nuovo', true, NOW)).toBe(false)
    expect(isReminderDue(meta({ startedAt: ago(8) }), null, 'nuovo', true, NOW)).toBe(true)
  })
  it('tace finché dura il "Più tardi"', () => {
    expect(isReminderDue(meta({ snoozedUntil: addDays(NOW, 1).toISOString() }), last(), 'nuovo', true, NOW)).toBe(false)
    expect(isReminderDue(meta({ snoozedUntil: addDays(NOW, -1).toISOString() }), last(), 'nuovo', true, NOW)).toBe(true)
  })
})

describe('ultimo backup', () => {
  it('sceglie il più recente', () => {
    const [a, b] = [last(3), last(1)]
    expect(newestBackup(a, b)).toBe(b)
    expect(newestBackup(b, a)).toBe(b)
    expect(newestBackup(undefined, a)).toBe(a)
  })
  it('ignora una data nel futuro di oltre un giorno (orologio sbagliato)', () => {
    expect(plausibleBackup(last(-30), NOW)).toBeNull()
    expect(plausibleBackup(last(-0.5), NOW)).not.toBeNull()
  })
})
