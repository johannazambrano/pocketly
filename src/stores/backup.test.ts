import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { addDays } from '@/domain/backupReminder'
import { fingerprint, stableStringify } from '@/utils/hash'
import { useBackupStore } from './backup'
import { useFinanceStore } from './finance'
import { useSyncStore } from './sync'

const stored = new Map<string, unknown>()
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => stored.get(key)),
  set: vi.fn(async (key: string, value: unknown) => void stored.set(key, value)),
  del: vi.fn(async (key: string) => void stored.delete(key)),
}))

const ago = (days: number) => addDays(new Date(), -days).toISOString()
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0'
let onVisible: (() => void)[] = []

function setup() {
  const finance = useFinanceStore()
  finance.data.oneTimeExpenses.push({ id: 'x', name: 'Caffè', amount: 120, date: '2026-12-01', categoryId: 'c', paymentMethodId: 'p', notes: '' })
  return { finance, sync: useSyncStore(), backup: useBackupStore() }
}

describe('useBackupStore', () => {
  beforeEach(() => {
    onVisible = []
    vi.stubGlobal('document', { addEventListener: (_: string, fn: () => void) => onVisible.push(fn), visibilityState: 'visible' })
    vi.stubGlobal('navigator', { userAgent: WINDOWS, maxTouchPoints: 0 })
    setActivePinia(createPinia())
    stored.clear()
  })

  it('il backup recente di un altro dispositivo zittisce il promemoria e ne mostra il nome', async () => {
    stored.set('backup-meta', { startedAt: ago(30), snoozedUntil: null, deviceId: 'qui' })
    const { finance, sync, backup } = setup()
    await backup.init()
    sync.settled = true
    expect(backup.reminderDue).toBe(true)
    await finance.applySynced({ ...finance.data, lastBackup: { at: ago(2), hash: 'h', deviceId: 'altrove', deviceName: 'iPhone' } })
    expect(backup.reminderDue).toBe(false)
    expect(backup.lastBackupDevice).toBe('iPhone')
    expect(backup.fromThisDevice).toBe(false)
    expect(backup.daysSinceBackup).toBe(2)
  })

  it('aspetta il primo tentativo di sincronizzazione', async () => {
    stored.set('backup-meta', { startedAt: ago(30), snoozedUntil: null, deviceId: 'qui' })
    const { sync, backup } = setup()
    await backup.init()
    expect(backup.reminderDue).toBe(false)
    sync.settled = true
    expect(backup.reminderDue).toBe(true)
  })

  it('senza sincronizzazione configurata non aspetta il server', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline') }))
    const { sync } = setup()
    await sync.init()
    expect(sync.settled).toBe(true)
  })

  it('segna nei dati quando e da dove, senza farli risultare modificati', async () => {
    const { finance, backup } = setup()
    await backup.init()
    expect(backup.unsaved).toBe(true)
    await backup.markBackedUp()
    expect(finance.data.lastBackup).toMatchObject({ deviceName: backup.automaticDeviceName })
    expect(backup.fromThisDevice).toBe(true)
    expect(backup.unsaved).toBe(false)
    await backup.setDeviceName('  PC ufficio ')
    await backup.markBackedUp()
    expect(backup.lastBackupDevice).toBe('PC ufficio')
    await backup.setDeviceName('')
    expect(backup.deviceName).toBe('')
  })

  it('porta nei dati il backup fatto prima dell\'aggiornamento, una volta sola', async () => {
    const { finance, backup } = setup()
    stored.set('backup-meta', { startedAt: ago(30), lastBackupAt: ago(9), lastBackupHash: fingerprint(stableStringify(finance.data)), snoozedUntil: null })
    await backup.init()
    expect(backup.daysSinceBackup).toBe(9)
    expect(backup.unsaved).toBe(false)
    expect(backup.fromThisDevice).toBe(true)
    expect(Object.keys(stored.get('backup-meta') as object).sort()).toEqual(['deviceId', 'snoozedUntil', 'startedAt'])
  })

  it('il backup precedente non prende il posto di uno più recente', async () => {
    const { finance, backup } = setup()
    finance.data.lastBackup = { at: ago(1), hash: 'h', deviceId: 'altrove' }
    stored.set('backup-meta', { startedAt: ago(30), lastBackupAt: ago(9), lastBackupHash: 'v', snoozedUntil: null })
    await backup.init()
    expect(finance.data.lastBackup.deviceId).toBe('altrove')
  })

  it('al rientro nell\'app aggiorna i giorni', async () => {
    vi.useFakeTimers()
    try {
      const { sync, backup } = setup()
      await backup.init()
      sync.settled = true
      expect(backup.reminderDue).toBe(false)
      vi.setSystemTime(addDays(new Date(), 8))
      onVisible.forEach((fn) => fn())
      await vi.advanceTimersByTimeAsync(0)
      expect(backup.reminderDue).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})
