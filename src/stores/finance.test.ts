import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { set } from 'idb-keyval'
import { useFinanceStore } from './finance'

/** Un archivio finto al posto di IndexedDB: si vede cosa l'app legge e cosa scrive. */
const stored = new Map<string, unknown>()
const writes: string[] = []
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => stored.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    writes.push(key)
    stored.set(key, value)
  }),
}))

describe('avvio con dati salvati che non si leggono', () => {
  beforeEach(() => {
    // I test girano senza browser: all'avvio lo store ascolta solo quando la pagina va in background.
    vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' })
    setActivePinia(createPinia())
    stored.clear()
    writes.length = 0
  })

  it('non scrive niente sopra i dati salvati e lo segnala', async () => {
    // Dati di una versione più nuova dell'app: questa non li sa leggere.
    const newer = { schemaVersion: 99, recurringExpenses: [{ id: 'r1' }] }
    stored.set('finance-data', newer)
    const finance = useFinanceStore()
    await finance.init('it')
    expect(finance.loadError).toBe(true)
    expect(finance.ready).toBe(true)
    // Anche cambiando qualcosa in memoria, niente arriva all'archivio.
    finance.data.oneTimeExpenses.push({ id: 'x', name: 'x', amount: 1, date: '2026-11-12', categoryId: 'c', paymentMethodId: 'p', notes: '' })
    await new Promise((r) => setTimeout(r, 400))
    expect(writes).toEqual([])
    expect(stored.get('finance-data')).toBe(newer)
  })

  it('senza dati salvati parte con quelli di serie e li salva, come prima', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    expect(finance.loadError).toBe(false)
    expect(writes).toEqual(['finance-data'])
  })
})

describe('inserimenti rapidi', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { addEventListener: () => {}, visibilityState: 'visible' })
    setActivePinia(createPinia())
    stored.clear()
    writes.length = 0
  })

  it('crea, riordina, elimina e registra spese variabili in 1-tap solo con importo fisso', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    const cat1 = finance.data.categories[0]!.id
    const cat2 = finance.data.categories[1]!.id
    const pm1 = finance.data.paymentMethods[0]!.id
    finance.addTag('tags', 'Lavoro')
    const tagId = finance.data.tags[0]!.id

    const caffe = finance.saveQuickExpense({
      name: '  Caffè  ',
      amount: 150,
      categoryId: cat1,
      paymentMethodId: pm1,
      notes: ' bar ',
      tagIds: [tagId],
    })
    const pranzo = finance.saveQuickExpense({
      name: 'Pranzo',
      categoryId: cat2,
      paymentMethodId: pm1,
      notes: '',
      tagIds: [],
    })

    expect(finance.quickExpenses.map((q) => q.name)).toEqual(['Caffè', 'Pranzo'])
    expect('amount' in pranzo).toBe(false)

    // Riordino
    finance.moveQuickExpense(pranzo.id, -1)
    expect(finance.quickExpenses.map((q) => q.id)).toEqual([pranzo.id, caffe.id])

    // Il rapido senza importo non registra direttamente
    expect(finance.triggerQuickExpense(pranzo, '2026-11-13')).toBeNull()

    // Il rapido con importo fisso crea una spesa variabile con data indicata
    const created = finance.triggerQuickExpense(caffe, '2026-11-13')
    expect(created).not.toBeNull()
    expect(created).toMatchObject({
      name: 'Caffè',
      amount: 150,
      date: '2026-11-13',
      categoryId: cat1,
      paymentMethodId: pm1,
      notes: 'bar',
      tagIds: [tagId],
    })
    expect(finance.data.oneTimeExpenses).toHaveLength(1)

    // tagUsage e deleteTag includono gli inserimenti rapidi
    expect(finance.tagUsage('tags', tagId)).toBe(2)
    expect(finance.tagUsage('categories', cat1)).toBe(2)
    finance.deleteTag('categories', cat1, cat2)
    expect(finance.quickExpenses.find((q) => q.id === caffe.id)?.categoryId).toBe(cat2)
    finance.deleteTag('tags', tagId)
    expect(finance.quickExpenses.find((q) => q.id === caffe.id)?.tagIds).toEqual([])

    finance.deleteQuickExpense(caffe.id)
    expect(finance.quickExpenses.map((q) => q.id)).toEqual([pranzo.id])
  })
})

describe('ciclo di vita: init una volta sola e dispose', () => {
  let doc: { addEventListener: ReturnType<typeof vi.fn>; removeEventListener: ReturnType<typeof vi.fn>; visibilityState: string }
  beforeEach(() => {
    vi.mocked(set).mockClear()
    doc = { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' }
    vi.stubGlobal('document', doc)
    setActivePinia(createPinia())
    stored.clear()
    writes.length = 0
  })

  it('chiamate ripetute, anche in contemporanea, caricano una volta e registrano un solo listener', async () => {
    const finance = useFinanceStore()
    await Promise.all([finance.init('it'), finance.init('it')])
    await finance.init('it')
    expect(doc.addEventListener).toHaveBeenCalledTimes(1)
    expect(writes).toEqual(['finance-data'])
  })

  it('dispose salva le modifiche in attesa, poi non salva più e toglie il listener', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    writes.length = 0
    finance.addTag('tags', 'Prima')
    await new Promise((r) => setTimeout(r, 0))
    await finance.dispose()
    expect(writes).toEqual(['finance-data'])
    expect(finance.ready).toBe(false)
    expect(doc.removeEventListener).toHaveBeenCalledWith('visibilitychange', doc.addEventListener.mock.calls[0]![1])

    finance.addTag('tags', 'Dopo')
    await new Promise((r) => setTimeout(r, 400))
    // Si guarda cosa è stato scritto: un timer lasciato da un test precedente può scrivere i dati del suo store.
    const savedTags = vi.mocked(set).mock.calls.map(([, value]) => ((value as { tags?: { name: string }[] }).tags ?? []).map((t) => t.name))
    expect(savedTags.some((names) => names.includes('Prima'))).toBe(true)
    expect(savedTags.some((names) => names.includes('Dopo'))).toBe(false)
  })

  it('dopo dispose, init ricarica da capo e il salvataggio automatico riparte', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    await finance.dispose()
    await finance.init('it')
    expect(finance.ready).toBe(true)
    finance.addTag('tags', 'Nuovo')
    await new Promise((r) => setTimeout(r, 400))
    expect(doc.addEventListener).toHaveBeenCalledTimes(2)
    const savedTags = vi.mocked(set).mock.calls.map(([, value]) => ((value as { tags?: { name: string }[] }).tags ?? []).map((t) => t.name))
    expect(savedTags.some((names) => names.includes('Nuovo'))).toBe(true)
  })

  it('resetForLock salva le modifiche pendenti, azzera data in RAM senza sovrascrivere IndexedDB e permette un nuovo init', async () => {
    const finance = useFinanceStore()
    await finance.init('it')
    const initialCategoriesCount = finance.data.categories.length
    expect(initialCategoriesCount).toBeGreaterThan(0)

    finance.addTag('tags', 'Tag prima del blocco')
    await new Promise((r) => setTimeout(r, 0))
    writes.length = 0

    await finance.resetForLock()

    // Le modifiche in sospeso sono state salvate prima dell'azzeramento in RAM
    expect(writes).toEqual(['finance-data'])
    expect(finance.ready).toBe(false)
    expect(finance.loadError).toBe(false)
    expect(finance.saveError).toBe(false)
    expect(finance.data.categories).toEqual([])
    expect(finance.data.tags).toEqual([])
    expect(finance.data.oneTimeExpenses).toEqual([])
    expect(doc.removeEventListener).toHaveBeenCalledWith('visibilitychange', doc.addEventListener.mock.calls[0]![1])

    // L'archivio su IndexedDB non è stato svuotato dal reset in RAM
    const persisted = stored.get('finance-data') as { categories: unknown[]; tags: { name: string }[] }
    expect(persisted.categories).toHaveLength(initialCategoriesCount)
    expect(persisted.tags.map((t) => t.name)).toContain('Tag prima del blocco')

    // Nessun salvataggio ulteriore neanche dopo l'attesa del debounce
    writes.length = 0
    await new Promise((r) => setTimeout(r, 400))
    expect(writes).toEqual([])

    // Un nuovo init ricarica regolarmente i dati salvati
    await finance.init('it')
    expect(finance.ready).toBe(true)
    expect(finance.data.tags.map((t) => t.name)).toContain('Tag prima del blocco')
  })
})
