import { describe, expect, it } from 'vitest'
import type { MonthSummary, UpcomingCharge, YearSummary } from './calculations'
import { groupUpcomingByMonth, mainFigureKind, paceSoFar, periodFigures, periodRange } from './dashboard'

const cat = [{ id: 'c', total: 1 }]
const catToDate = [{ id: 'c', total: 2 }]

function year(over: Partial<YearSummary> = {}): YearSummary {
  return {
    periodStartMonth: 0,
    totalIncome: 300_000,
    oneTimeTotal: 50_000,
    recurringInPeriod: 120_000,
    totalExpenses: 170_000,
    incomeToDate: 250_000,
    expensesToDate: 150_000,
    oneTimeToDate: 40_000,
    recurringToDate: 110_000,
    balanceToDate: 100_000,
    projectedIncome: 320_000,
    projectedBalance: 150_000,
    monthlyRecurring: 10_000,
    byCategory: cat,
    byPaymentMethod: cat,
    byCategoryToDate: catToDate,
    byPaymentMethodToDate: catToDate,
    ...over,
  }
}

function month(over: Partial<MonthSummary> = {}): MonthSummary {
  return {
    timing: 'current',
    income: 200_000,
    expenses: 120_000,
    balance: 80_000,
    oneTimeTotal: 30_000,
    recurringInMonth: 90_000,
    byCategory: cat,
    byPaymentMethod: cat,
    incomeToDate: 150_000,
    expensesToDate: 70_000,
    oneTimeToDate: 20_000,
    recurringToDate: 50_000,
    balanceToDate: 80_000,
    byCategoryToDate: catToDate,
    byPaymentMethodToDate: catToDate,
    projectedIncome: 230_000,
    projectedBalance: 110_000,
    ...over,
  }
}

describe('periodFigures: mese', () => {
  it('in corso: cifre fino a oggi, in arrivo il resto', () => {
    const f = periodFigures(year(), month(), false, 0)
    expect(f).toMatchObject({
      income: 150_000,
      expenses: 70_000,
      incomeAhead: { toCome: 80_000, estimated: 30_000 },
      expensesAhead: 50_000,
      balance: 80_000,
      projected: 110_000,
      recurring: 50_000,
      variable: 20_000,
      byCategory: catToDate,
    })
  })

  it('passato: tutto il mese, niente previsto né in arrivo', () => {
    const f = periodFigures(year(), month({ timing: 'past', incomeToDate: 200_000, expensesToDate: 120_000 }), false, 0)
    expect(f).toMatchObject({
      income: 200_000,
      expenses: 120_000,
      incomeAhead: { toCome: 0, estimated: 0 },
      balance: 80_000,
      projected: null,
      recurring: 90_000,
      variable: 30_000,
      byCategory: cat,
    })
  })

  it('futuro: le uscite in arrivo sono tutte quelle programmate', () => {
    const f = periodFigures(year(), month({ timing: 'future', incomeToDate: 0, expensesToDate: 0 }), false, 0)
    expect(f.expensesAhead).toBe(120_000)
    expect(f.incomeAhead).toEqual({ toCome: 30_000, estimated: 30_000 })
  })

  it('i salvadanai tolgono da saldo e previsto, non da entrate e uscite', () => {
    const f = periodFigures(year(), month(), false, 5_000)
    expect(f.balance).toBe(75_000)
    expect(f.projected).toBe(105_000)
    expect(f.income).toBe(150_000)
    expect(f.expenses).toBe(70_000)
  })
})

describe('periodFigures: anno', () => {
  it('in corso: fino a oggi, con il previsto a fine anno', () => {
    const f = periodFigures(year(), null, false, 0)
    expect(f).toMatchObject({
      income: 250_000,
      expenses: 150_000,
      incomeAhead: { toCome: 70_000, estimated: 20_000 },
      expensesAhead: 20_000,
      balance: 100_000,
      projected: 150_000,
      byCategory: catToDate,
    })
  })

  it('passato: niente previsto né entrate in arrivo', () => {
    const f = periodFigures(year(), null, true, 0)
    expect(f.projected).toBeNull()
    expect(f.incomeAhead).toEqual({ toCome: 0, estimated: 0 })
  })
})

describe('estimateDecisive', () => {
  it('vero solo se il previsto è positivo grazie alla stima', () => {
    // previsto 10.000, stima 30.000: senza stima sarebbe sotto zero
    expect(periodFigures(year(), month({ projectedBalance: 10_000 }), false, 0).estimateDecisive).toBe(true)
    // previsto ampio: la stima non decide
    expect(periodFigures(year(), month(), false, 0).estimateDecisive).toBe(false)
    // sotto zero comunque: resta rosso, non neutro
    expect(periodFigures(year(), month({ projectedBalance: -1 }), false, 0).estimateDecisive).toBe(false)
  })
})

describe('mainFigureKind', () => {
  it('mese futuro: sempre il previsto', () => {
    const m = month({ timing: 'future' })
    expect(mainFigureKind(m, periodFigures(year(), m, false, 0))).toBe('future')
  })

  it('periodo in corso con qualcosa ancora in arrivo: il previsto', () => {
    expect(mainFigureKind(month(), periodFigures(year(), month(), false, 0))).toBe('projected')
    expect(mainFigureKind(null, periodFigures(year(), null, false, 0))).toBe('projected')
  })

  it('previsto uguale al saldo, o periodo passato: il saldo', () => {
    const still = month({ projectedBalance: 80_000 })
    expect(mainFigureKind(still, periodFigures(year(), still, false, 0))).toBe('month')
    const past = month({ timing: 'past' })
    expect(mainFigureKind(past, periodFigures(year(), past, false, 0))).toBe('month')
    expect(mainFigureKind(null, periodFigures(year(), null, true, 0))).toBe('year')
  })
})

describe('periodRange', () => {
  it('un mese o tutto l’anno', () => {
    expect(periodRange(2026, 1)).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(periodRange(2026, 'all')).toEqual({ from: '2026-01-01', to: '2026-12-31' })
  })
})

describe('paceSoFar', () => {
  it('riporta la media al giorno di oggi', () => {
    expect(paceSoFar(30_000, '2026-11-15')).toBe(15_000)
    expect(paceSoFar(31_000, '2026-12-01')).toBe(1_000)
    expect(paceSoFar(10_000, '2026-02-28')).toBe(10_000)
  })
})

describe('groupUpcomingByMonth', () => {
  const charge = (key: string, date: string, amount: number): UpcomingCharge => ({
    key,
    id: key,
    source: 'recurring',
    name: key,
    amount,
    date,
    daysLeft: 1,
  })
  const all = [
    charge('a', '2026-11-20', 1_000),
    charge('b', '2026-11-28', 2_000),
    charge('c', '2026-12-05', 500),
    charge('d', '2026-12-10', 700),
  ]

  it('un gruppo per mese, nell’ordine degli addebiti', () => {
    const groups = groupUpcomingByMonth(all, all)
    expect(groups.map((g) => [g.month, g.total, g.charges.map((c) => c.key)])).toEqual([
      [10, 3_000, ['a', 'b']],
      [11, 1_200, ['c', 'd']],
    ])
  })

  it('il totale del mese conta anche le righe nascoste', () => {
    const groups = groupUpcomingByMonth(all.slice(0, 3), all)
    expect(groups.at(-1)).toMatchObject({ month: 11, total: 1_200 })
    expect(groups.at(-1)!.charges.map((c) => c.key)).toEqual(['c'])
  })

  it('niente addebiti, niente gruppi', () => {
    expect(groupUpcomingByMonth([], [])).toEqual([])
  })
})
