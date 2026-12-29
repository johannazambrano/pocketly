import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { EncryptedBackup } from '@/services/backupCrypto'
import type { SyncState } from '@/services/sync/engine'
import { useFinanceStore } from './finance'
import { useSyncStore } from './sync'

/** Come IndexedDB: copia i valori con `structuredClone`, che rifiuta i proxy reattivi di Vue. */
const stored = new Map<string, unknown>()
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => stored.get(key)),
  set: vi.fn(async (key: string, value: unknown) => void stored.set(key, structuredClone(value))),
  del: vi.fn(async (key: string) => void stored.delete(key)),
}))

const server: { version: number; payload: EncryptedBackup | null } = { version: 0, payload: null }
vi.mock('@/services/sync/api', () => ({
  isSyncServerAvailable: async () => true,
  createSyncApi: () => ({
    pull: async (known: number | null) => (known === server.version ? { changed: false } : { changed: true, ...server }),
    push: async (base: number, payload: EncryptedBackup) => {
      if (base !== server.version) return { saved: false, version: server.version }
      server.version++
      server.payload = payload
      return { saved: true, version: server.version }
    },
  }),
}))

const PASSWORD = 'password-di-prova'
const expense = (id: string) => ({ id, name: 'Caffè', amount: 120, date: '2026-12-01', categoryId: 'c', paymentMethodId: 'p', notes: '', tagIds: [] })
const savedState = () => (stored.get('sync-config') as { state: SyncState } | undefined)?.state

describe('stato della sincronizzazione salvato sul dispositivo', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'setTimeout'] })
    vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' })
    vi.stubGlobal('window', { addEventListener: () => {} })
    setActivePinia(createPinia())
    stored.clear()
    server.version = 0
    server.payload = null
    return () => vi.useRealTimers()
  })

  it('si aggiorna a ogni sincronizzazione, non solo al collegamento', async () => {
    const finance = useFinanceStore()
    const sync = useSyncStore()
    await sync.connect('k', PASSWORD)
    expect(savedState()?.version).toBe(1)
    finance.data.oneTimeExpenses.push(expense('a'))
    await sync.syncNow()
    expect(sync.status).toBe('synced')
    expect(savedState()?.version).toBe(2)
    expect(savedState()?.base.oneTimeExpenses).toHaveLength(1)
  })

  it.each(['server', 'device'] as const)('si salva anche dopo la scelta dei dati (%s)', async (source) => {
    useFinanceStore().data.oneTimeExpenses.push(expense('a'))
    await useSyncStore().connect('k', PASSWORD)
    stored.clear()
    setActivePinia(createPinia())
    useFinanceStore().data.oneTimeExpenses.push(expense('b'))
    const sync = useSyncStore()
    expect(await sync.connect('k', PASSWORD)).toBe('choose')
    await sync.choose(source)
    expect(savedState()?.base.oneTimeExpenses.map((e) => e.id)).toEqual([source === 'server' ? 'a' : 'b'])
  })
})
