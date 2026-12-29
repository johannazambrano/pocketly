import { describe, expect, it } from 'vitest'
import { BackupFormatError, NewerFormatError, parseBackup } from './migration'
import { CURRENT_SCHEMA_VERSION } from '@/types/models'

/** Formato salvato dal prototipo index.html (`finances_tracker_multiyr`). */
const prototypeBackup = {
  currentYear: '2026',
  categories: [
    { name: 'Financial', color: '#10b981' },
    { name: "Sant'Anna", color: '#ff0000' },
  ],
  paymentMethods: ['Bank Transfer', 'PayPal'],
  years: {
    '2026': {
      oneTimeExpenses: [
        { id: 1, name: 'luce', amount: 63.1, category: "Sant'Anna", date: '2026-10-01', month: 'October', payment: 'Bank Transfer', notes: '' },
        { id: 2, name: 'orfana', amount: 10, category: 'Categoria eliminata', date: '2026-10-02', payment: 'PayPal' },
      ],
      recurringExpenses: [
        { id: 3, name: 'mutuo', amount: 502, category: 'Financial', frequency: 'Monthly', payment: 'Bank Transfer' },
        { id: 4, name: 'bollo', amount: 120, category: 'Financial', frequency: 'Semi-annual', payment: 'Bank Transfer' },
      ],
      incomes: [{ id: 5, name: 'stipendio', amount: 2000, category: 'Financial', date: '2026-10-27', payment: 'Bank Transfer' }],
      simulations: [{ id: 6, name: 'TV', amount: 499.99, monthIndex: 11, monthName: 'December' }],
      loans: [{ id: 7, name: 'Mario', amount: 300, type: 'given', date: '2026-09-01', notes: '', repayments: [{ id: 8, amount: 100, date: '2026-09-15' }] }],
    },
  },
}

describe('parseBackup – prototipo', () => {
  const data = parseBackup(prototypeBackup)
  const catName = (id: string) => data.categories.find((c) => c.id === id)?.name

  it('converte gli importi in centesimi', () => {
    expect(data.oneTimeExpenses[0]!.amount).toBe(6310)
    expect(data.simulations[0]!.amount).toBe(49999)
    expect(data.loans[0]!.repayments[0]!.amount).toBe(10000)
  })

  it('collega categorie e metodi per id, mantenendo i colori', () => {
    expect(catName(data.oneTimeExpenses[0]!.categoryId)).toBe("Sant'Anna")
    expect(data.categories.find((c) => c.name === "Sant'Anna")!.color).toBe('#ff0000')
    expect(data.paymentMethods.map((p) => p.name)).toEqual(['Bank Transfer', 'PayPal'])
  })

  it('non distingue maiuscole e minuscole nei nomi', () => {
    const d = parseBackup({
      paymentMethods: [{ name: 'Paypal', color: '#221675' }],
      years: { '2026': { oneTimeExpenses: [{ id: 1, name: 'x', amount: 1, category: 'A', date: '2026-01-01', payment: 'PayPal' }] } },
    })
    expect(d.paymentMethods.map((p) => p.name)).toEqual(['Paypal'])
    expect(d.oneTimeExpenses[0]!.paymentMethodId).toBe(d.paymentMethods[0]!.id)
  })

  it('ricrea le categorie citate ma non più esistenti', () => {
    expect(catName(data.oneTimeExpenses[1]!.categoryId)).toBe('Categoria eliminata')
  })

  it('trasforma le ricorrenze con data di inizio e frequenza corretta', () => {
    expect(data.recurringExpenses.map((r) => [r.name, r.frequency, r.startDate])).toEqual([
      ['mutuo', 'monthly', '2026-01-01'],
      ['bollo', 'semiannual', '2026-01-01'],
    ])
  })

  it('porta simulazioni e prestiti', () => {
    expect(data.simulations[0]).toMatchObject({ year: 2026, month: 11 })
    expect(data.loans[0]).toMatchObject({ name: 'Mario', type: 'given', amount: 30000 })
  })
})

describe('parseBackup – schema v2', () => {
  it('è idempotente su un backup esportato', () => {
    const v2 = parseBackup(prototypeBackup)
    expect(parseBackup(JSON.parse(JSON.stringify(v2)))).toEqual(v2)
  })

  it('scarta le voci malformate', () => {
    const data = parseBackup({
      schemaVersion: 2,
      oneTimeExpenses: [
        { id: 'a', name: 'ok', amount: 100, date: '2026-01-01', categoryId: 'c', paymentMethodId: 'p' },
        { id: 'b', name: 'importo decimale', amount: 1.5, date: '2026-01-01' },
        { id: 'c', name: 'data errata', amount: 100, date: '2026-02-30' },
      ],
    })
    expect(data.oneTimeExpenses.map((e) => e.id)).toEqual(['a'])
  })

  it('le impostazioni di previsione hanno un valore predefinito e si conservano', () => {
    expect(parseBackup({ schemaVersion: 2 }).forecast).toEqual({ estimateIncome: true, incomeCategoryIds: [] })
    expect(parseBackup(prototypeBackup).forecast).toEqual({ estimateIncome: true, incomeCategoryIds: [] })
    const saved = parseBackup({ schemaVersion: 2, forecast: { estimateIncome: true, incomeCategoryIds: ['a', 'b'] } })
    expect(saved.forecast).toEqual({ estimateIncome: true, incomeCategoryIds: ['a', 'b'] })
    expect(parseBackup(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
  })

  it('la stima è accesa finché l’utente non la spegne di persona', () => {
    // Dati salvati prima della modifica: "spenta" era il valore di serie, non una scelta.
    expect(parseBackup({ schemaVersion: 2, forecast: { estimateIncome: false, incomeCategoryIds: [] } }).forecast.estimateIncome).toBe(true)
    const off = parseBackup({ schemaVersion: 2, forecast: { estimateIncome: false, incomeCategoryIds: [], estimateChosen: true } })
    expect(off.forecast).toEqual({ estimateIncome: false, incomeCategoryIds: [], estimateChosen: true })
    expect(parseBackup(JSON.parse(JSON.stringify(off)))).toEqual(off)
  })

  it('ignora impostazioni di previsione malformate', () => {
    const data = parseBackup({ schemaVersion: 2, forecast: { estimateIncome: 'sì', incomeCategoryIds: ['a', 5, null], estimateChosen: true } })
    expect(data.forecast).toEqual({ estimateIncome: false, incomeCategoryIds: ['a'], estimateChosen: true })
    expect(parseBackup({ schemaVersion: 2, forecast: 'boh' }).forecast.estimateIncome).toBe(true)
  })

  it('il budget è vuoto nei vecchi backup e si conserva in quelli nuovi', () => {
    expect(parseBackup({ schemaVersion: 2 }).budget).toEqual({ limits: {} })
    expect(parseBackup(prototypeBackup).budget).toEqual({ limits: {} })
    const raw = {
      schemaVersion: 2,
      categories: [{ id: 'c1', name: 'Cibo', color: '#112233' }],
      budget: { limits: { c1: 30000 } },
    }
    const saved = parseBackup(raw)
    expect(saved.budget.limits).toEqual({ c1: 30000 })
    expect(parseBackup(JSON.parse(JSON.stringify(saved)))).toEqual(saved)
  })

  it('scarta limiti di budget non validi o di categorie che non esistono', () => {
    const data = parseBackup({
      schemaVersion: 2,
      categories: [
        { id: 'a', name: 'A', color: '#112233' },
        { id: 'b', name: 'B', color: '#112233' },
        { id: 'c', name: 'C', color: '#112233' },
        { id: 'd', name: 'D', color: '#112233' },
      ],
      budget: { limits: { a: 1000, b: -5, c: 'tanto', d: 12.5, gone: 2000 } },
    })
    expect(data.budget.limits).toEqual({ a: 1000 })
    expect(parseBackup({ schemaVersion: 2, budget: 'boh' }).budget).toEqual({ limits: {} })
  })

  it('normalizza e conserva i promemoria delle spese ricorrenti, omettendoli se vuoti', () => {
    const data = parseBackup({
      schemaVersion: 2,
      recurringExpenses: [
        {
          id: 'r1',
          name: 'Affitto',
          amount: 50000,
          frequency: 'monthly',
          startDate: '2026-01-01',
          endDate: null,
          categoryId: 'c1',
          paymentMethodId: 'p1',
          notifications: [
            { daysBefore: 0, time: '08:00' },
            { daysBefore: 2, time: '09:00' },
            { daysBefore: 2, time: '09:00' },
            { daysBefore: -5, time: '99:99' },
          ],
        },
        {
          id: 'r2',
          name: 'Luce',
          amount: 4000,
          frequency: 'monthly',
          startDate: '2026-01-01',
          endDate: null,
          categoryId: 'c1',
          paymentMethodId: 'p1',
          notifications: [],
        },
      ],
    })
    expect(data.recurringExpenses[0]!.notifications).toEqual([
      { daysBefore: 2, time: '09:00' },
      { daysBefore: 0, time: '08:00' },
    ])
    expect('notifications' in data.recurringExpenses[1]!).toBe(false)
    expect(parseBackup(JSON.parse(JSON.stringify(data)))).toEqual(data)
  })

  it('conserva il collegamento tra le parti di una spesa divisa, e lo omette se manca o non è valido', () => {
    const base = { name: 'Netflix', amount: 1300, frequency: 'monthly', startDate: '2026-01-15', endDate: null, categoryId: 'c', paymentMethodId: 'p' }
    const data = parseBackup({
      schemaVersion: 2,
      recurringExpenses: [
        { ...base, id: 'a', seriesId: 'a', endDate: '2026-11-14' },
        { ...base, id: 'b', seriesId: 'a', startDate: '2026-11-15' },
        { ...base, id: 'c' },
        { ...base, id: 'd', seriesId: 42 },
      ],
    })
    expect(data.recurringExpenses.map((r) => r.seriesId)).toEqual(['a', 'a', undefined, undefined])
    expect('seriesId' in data.recurringExpenses[2]!).toBe(false)
    expect(parseBackup(JSON.parse(JSON.stringify(data)))).toEqual(data)
  })

  it('rifiuta formati sconosciuti', () => {
    expect(() => parseBackup({ foo: 1 })).toThrow(BackupFormatError)
    expect(() => parseBackup('ciao')).toThrow(BackupFormatError)
  })

  it('gestisce i tag con retrocompatibilità per backup schema v2 precedenti', () => {
    const withoutTags = parseBackup({
      schemaVersion: 2,
      oneTimeExpenses: [{ id: '1', name: 'Spesa', amount: 500, date: '2026-01-01', categoryId: 'c1', paymentMethodId: 'p1' }],
      incomes: [{ id: 'inc1', name: 'Stipendio', amount: 200000, date: '2026-01-27', categoryId: 'c1', paymentMethodId: 'p1' }],
    })
    expect(withoutTags.tags).toEqual([])
    expect(withoutTags.oneTimeExpenses[0]!.tagIds).toEqual([])
    expect(withoutTags.incomes[0]!.tagIds).toEqual([])
    expect(withoutTags.incomes[0]!.notes).toBe('')

    const withTags = parseBackup({
      schemaVersion: 2,
      tags: [{ id: 't1', name: 'Vacanza', color: '#123456' }],
      oneTimeExpenses: [{ id: '1', name: 'Hotel', amount: 15000, date: '2026-07-01', categoryId: 'c1', paymentMethodId: 'p1', tagIds: ['t1'] }],
      incomes: [{ id: 'inc2', name: 'Premio', amount: 50000, date: '2026-07-27', categoryId: 'c1', paymentMethodId: 'p1', notes: 'Extra', tagIds: ['t1'] }],
    })
    expect(withTags.tags).toEqual([{ id: 't1', name: 'Vacanza', color: '#123456' }])
    expect(withTags.oneTimeExpenses[0]!.tagIds).toEqual(['t1'])
    expect(withTags.incomes[0]!.tagIds).toEqual(['t1'])
    expect(withTags.incomes[0]!.notes).toBe('Extra')
  })

  it('normalizza gli obiettivi di risparmio e mantiene la retrocompatibilità', () => {
    // Backup senza savingsGoals
    const withoutGoals = parseBackup({ schemaVersion: 2 })
    expect(withoutGoals.savingsGoals).toEqual([])

    // Backup con savingsGoals validi e non validi
    const withGoals = parseBackup({
      schemaVersion: 2,
      savingsGoals: [
        { id: 'g1', name: 'Fondo emergenza', targetAmount: 300000, currentAmount: 50000, targetDate: '2026-12-31', color: '#10b981', notes: 'Banca' },
        { id: 'g2', name: 'Importo non valido', targetAmount: -50, currentAmount: 0, targetDate: '2026-12-31' },
        { id: 'g3', name: 'Senza target', currentAmount: 1000, targetDate: '2026-12-31' },
        { id: 'g4', name: 'Auto', targetAmount: 500000, targetDate: '2027-06-30' },
      ],
    })
    expect(withGoals.savingsGoals.length).toBe(2)
    expect(withGoals.savingsGoals[0]).toEqual({
      id: 'g1',
      name: 'Fondo emergenza',
      targetAmount: 300000,
      targetDate: '2026-12-31',
      color: '#10b981',
      notes: 'Banca',
    })
    expect(withGoals.savingsGoals[1]).toMatchObject({
      id: 'g4',
      name: 'Auto',
      targetAmount: 500000,
      targetDate: '2027-06-30',
    })
    // L'importo accantonato salvato sul salvadanaio (versione precedente) diventa un movimento con id fisso
    expect(withGoals.savingsMovements).toEqual([
      { id: 'g1-iniziale', goalId: 'g1', date: expect.any(String), amount: 50000 },
    ])
  })

  it('tiene i movimenti dei salvadanai validi e scarta quelli senza salvadanaio', () => {
    const parsed = parseBackup({
      schemaVersion: 2,
      savingsGoals: [{ id: 'g1', name: 'Auto', targetAmount: 500000, currentAmount: 9999, targetDate: '2027-06-30' }],
      savingsMovements: [
        { id: 'm1', goalId: 'g1', date: '2026-11-01', amount: 10000 },
        { id: 'm2', goalId: 'g1', date: '2026-11-02', amount: -2500 },
        { id: 'm3', goalId: 'altro', date: '2026-11-02', amount: 100 },
        { id: 'm4', goalId: 'g1', date: '2026-11-02', amount: 0 },
        { id: 'm5', goalId: 'g1', date: '2026-11-02', amount: 1.5 },
      ],
    })
    // Con movimenti già presenti il vecchio currentAmount non si aggiunge una seconda volta
    expect(parsed.savingsMovements.map((m) => m.id)).toEqual(['m1', 'm2'])
  })

  it('gestisce gli inserimenti rapidi con retrocompatibilità e validazione difensiva', () => {
    expect(parseBackup({ schemaVersion: 2 }).quickExpenses).toEqual([])
    expect(parseBackup(prototypeBackup).quickExpenses).toEqual([])

    const parsed = parseBackup({
      schemaVersion: 2,
      quickExpenses: [
        { id: 'q1', name: '  Caffè  ', amount: 150, categoryId: 'c1', paymentMethodId: 'p1', notes: 'bar', tagIds: ['t1', 5] },
        { id: 'q2', name: 'Pranzo', categoryId: 'c1', paymentMethodId: 'p1' },
        { id: 'q3', name: '   ', amount: 100 },
        { id: 'q4', name: 'Decimale', amount: 1.5 },
        { id: 'q5', name: 'Zero', amount: 0 },
      ],
    })
    expect(parsed.quickExpenses).toEqual([
      { id: 'q1', name: 'Caffè', amount: 150, categoryId: 'c1', paymentMethodId: 'p1', notes: 'bar', tagIds: ['t1'] },
      { id: 'q2', name: 'Pranzo', categoryId: 'c1', paymentMethodId: 'p1', notes: '', tagIds: [] },
    ])
    expect('amount' in parsed.quickExpenses[1]!).toBe(false)
    expect(parseBackup(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed)
  })
})

describe('dati di una versione più nuova', () => {
  it('li rifiuta invece di leggerli come un formato vecchio', () => {
    expect(() => parseBackup({ schemaVersion: CURRENT_SCHEMA_VERSION + 1, oneTimeExpenses: [], categories: [] })).toThrow(NewerFormatError)
  })

  it('legge i dati in formato 2 e 3 e li porta al formato corrente', () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(3)
    const fromV2 = parseBackup({ schemaVersion: 2, incomes: [{ id: 'i1', name: 'Stipendio', amount: 100000, date: '2026-11-01', categoryId: 'c', paymentMethodId: 'p', notes: 'novembre', tagIds: ['t'] }] })
    expect(fromV2.schemaVersion).toBe(3)
    expect(fromV2.incomes[0]).toMatchObject({ notes: 'novembre', tagIds: ['t'] })
    expect(parseBackup({ schemaVersion: 3 }).schemaVersion).toBe(3)
  })
})

describe('ultimo backup', () => {
  const last = { at: '2026-12-27T17:42:00.000Z', hash: 'abc', deviceId: 'd1', deviceName: 'PC ufficio' }
  const read = (lastBackup: unknown) => parseBackup({ schemaVersion: 3, lastBackup }).lastBackup

  it('lo conserva e, se manca, non lo aggiunge', () => {
    expect(read(last)).toEqual(last)
    expect('lastBackup' in parseBackup({ schemaVersion: 3 })).toBe(false)
  })
  it('scarta il record malformato, o solo il dispositivo', () => {
    for (const bad of ['x', null, { ...last, at: 'boh' }, { ...last, hash: 5 }]) expect(read(bad)).toBeUndefined()
    expect(read({ ...last, deviceId: 7, deviceName: ' ' })).toEqual({ at: last.at, hash: last.hash })
    expect(read({ ...last, deviceName: 'x'.repeat(99) })?.deviceName).toHaveLength(40)
  })
})
