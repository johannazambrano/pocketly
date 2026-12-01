import type { Cents, FinanceData, Id } from '@/types/models'
import { monthIndex, parseIsoDate, todayIso } from '@/utils/dates'
import { amountInMonth } from '../recurrence'
import { inYear, periodStartMonth, sum } from './shared'

export interface ForecastRow {
  month: number
  income: Cents
  /** True se al valore è stata aggiunta la stima delle entrate (funzione facoltativa). */
  incomeEstimated: boolean
  expenses: Cents
  balance: Cents
  cumulative: Cents
}

/** Quanti mesi con entrate nelle categorie scelte servono a calcolare la stima. */
export const ESTIMATE_MONTHS = 3

/**
 * Categorie di entrata da stimare: quelle scelte dall'utente oppure, se non ne ha scelte, quelle che si
 * ripetono, cioè presenti in almeno 2 dei 3 mesi prima di quello di oggi (es. lo stipendio).
 * Un rimborso o un regalo occasionale non si ripete e resta fuori.
 */
export function estimateCategoryIds(data: FinanceData, today: string): Id[] {
  if (data.forecast.incomeCategoryIds.length) return data.forecast.incomeCategoryIds
  const t = parseIsoDate(today)
  const now = monthIndex(t.year, t.month)
  const monthsByCategory = new Map<Id, Set<number>>()
  for (const i of data.incomes) {
    const { year, month } = parseIsoDate(i.date)
    const key = monthIndex(year, month)
    if (key < now - 3 || key >= now) continue
    if (!monthsByCategory.has(i.categoryId)) monthsByCategory.set(i.categoryId, new Set())
    monthsByCategory.get(i.categoryId)!.add(key)
  }
  return [...monthsByCategory.entries()].filter(([, months]) => months.size >= 2).map(([id]) => id)
}

/**
 * Stima dell'entrata mensile: media degli ultimi mesi (fino a `ESTIMATE_MONTHS`) in cui ci sono state
 * entrate nelle categorie scelte dall'utente. Conta solo ciò che è già successo (data fino a oggi).
 * Restituisce 0 se la stima è disattivata, se non ci sono categorie o se non c'è ancora nulla su cui basarla.
 */
export function estimateMonthlyIncome(data: FinanceData, today: string): Cents {
  if (!data.forecast.estimateIncome) return 0
  const chosen = new Set(estimateCategoryIds(data, today))
  if (!chosen.size) return 0
  const perMonth = new Map<number, Cents>()
  for (const i of data.incomes) {
    if (!chosen.has(i.categoryId) || i.date > today) continue
    const { year, month } = parseIsoDate(i.date)
    const key = monthIndex(year, month)
    perMonth.set(key, (perMonth.get(key) ?? 0) + i.amount)
  }
  const latest = [...perMonth.entries()].sort((a, b) => b[0] - a[0]).slice(0, ESTIMATE_MONTHS)
  return latest.length ? Math.round(sum(latest.map(([, total]) => total)) / latest.length) : 0
}

export interface IncomeOfMonth {
  income: Cents
  estimated: boolean
}

/**
 * Entrate mese per mese, dal mese di inizio del periodo attivo a dicembre.
 * Le entrate non sono ricorrenti: ogni mese vale ciò che è stato registrato, e un mese senza entrate vale 0.
 * L'unica eccezione è la stima facoltativa, che si aggiunge solo al mese corrente e a quelli futuri
 * quando in quel mese non c'è ancora un'entrata delle categorie scelte. I mesi passati non si stimano mai.
 * Interna a `calculations/` (la usano anche i riepiloghi): non è riesportata da `@/domain/calculations`.
 */
export function incomeByMonth(data: FinanceData, year: number, today: string): Map<number, IncomeOfMonth> {
  const t = parseIsoDate(today)
  const currentMonth = monthIndex(t.year, t.month)
  const estimate = estimateMonthlyIncome(data, today)
  const chosen = new Set(estimateCategoryIds(data, today))
  const incomes = inYear(data.incomes, year)

  const result = new Map<number, IncomeOfMonth>()
  for (let m = periodStartMonth(data, year); m < 12; m++) {
    const inMonth = incomes.filter((i) => parseIsoDate(i.date).month === m)
    const registered = sum(inMonth.map((i) => i.amount))
    const hasChosen = inMonth.some((i) => chosen.has(i.categoryId))
    const stimable = monthIndex(year, m) >= currentMonth && !hasChosen && estimate > 0
    result.set(m, { income: registered + (stimable ? estimate : 0), estimated: stimable })
  }
  return result
}

/**
 * Proiezione mese per mese, dal mese di inizio del periodo attivo a dicembre.
 * Entrate: solo quelle registrate (vedi `incomeByMonth`), più la stima se l'utente l'ha attivata.
 */
export function forecast(data: FinanceData, year: number, today: string = todayIso()): ForecastRow[] {
  const incomes = incomeByMonth(data, year, today)
  const oneTime = inYear(data.oneTimeExpenses, year)
  const simulations = data.simulations.filter((s) => s.year === year)

  const rows: ForecastRow[] = []
  let cumulative = 0
  for (const [m, { income, estimated }] of incomes) {
    const expenses =
      sum(oneTime.filter((e) => parseIsoDate(e.date).month === m).map((e) => e.amount)) +
      sum(data.recurringExpenses.map((r) => amountInMonth(r, year, m))) +
      sum(simulations.filter((s) => s.month === m).map((s) => s.amount))
    const balance = income - expenses
    cumulative += balance
    rows.push({ month: m, income, incomeEstimated: estimated, expenses, balance, cumulative })
  }
  return rows
}
