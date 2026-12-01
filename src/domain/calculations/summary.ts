import type { Cents, FinanceData, Id, Loan } from '@/types/models'
import { monthIndex, parseIsoDate, todayIso, yearOf } from '@/utils/dates'
import { chargeIn, isActiveInYear, monthlyEquivalent } from '../recurrence'
import { monthBreakdown } from './breakdown'
import { incomeByMonth } from './forecast'
import { addTo, cutoffDate, inYear, periodStartMonth, sortedTotals, sum, type TagTotal } from './shared'

export interface YearSummary {
  /** Primo mese del periodo attivo (0–11); il periodo arriva sempre a dicembre. */
  periodStartMonth: number
  /** Entrate registrate nell'anno (comprese quelle con data futura). */
  totalIncome: Cents
  oneTimeTotal: Cents
  /** Addebiti ricorrenti che cadono nel periodo attivo. */
  recurringInPeriod: Cents
  /** Uscite dell'anno: una tantum registrate e ricorrenze programmate fino a dicembre. */
  totalExpenses: Cents
  /** Quanto è già successo: solo movimenti con data fino a oggi (per un anno passato, tutto l'anno). */
  incomeToDate: Cents
  expensesToDate: Cents
  /** Le due parti di `expensesToDate`: spese una tantum e addebiti ricorrenti già avvenuti. */
  oneTimeToDate: Cents
  recurringToDate: Cents
  balanceToDate: Cents
  /** Entrate dell'anno più, se attivata, la stima dei mesi da oggi in poi. */
  projectedIncome: Cents
  /** Saldo a fine anno: entrate previste meno tutte le uscite programmate (simulazioni escluse). */
  projectedBalance: Cents
  /** Somma dei costi mensili equivalenti delle ricorrenze attive nell'anno. */
  monthlyRecurring: number
  /** Uscite di tutto l'anno, comprese quelle programmate fino a dicembre. */
  byCategory: TagTotal[]
  byPaymentMethod: TagTotal[]
  /** Solo le uscite già avvenute: tornano con `expensesToDate`. */
  byCategoryToDate: TagTotal[]
  byPaymentMethodToDate: TagTotal[]
}

export function yearSummary(data: FinanceData, year: number, today: string = todayIso()): YearSummary {
  const start = periodStartMonth(data, year)
  const cutoff = cutoffDate(year, today)
  const oneTime = inYear(data.oneTimeExpenses, year)
  const byCategory = new Map<Id, Cents>()
  const byPayment = new Map<Id, Cents>()
  const byCategoryToDate = new Map<Id, Cents>()
  const byPaymentToDate = new Map<Id, Cents>()

  for (const e of oneTime) {
    addTo(byCategory, e.categoryId, e.amount)
    addTo(byPayment, e.paymentMethodId, e.amount)
    if (e.date <= cutoff) {
      addTo(byCategoryToDate, e.categoryId, e.amount)
      addTo(byPaymentToDate, e.paymentMethodId, e.amount)
    }
  }

  let recurringInPeriod = 0
  let recurringToDate = 0
  for (const r of data.recurringExpenses) {
    for (let m = start; m < 12; m++) {
      const charge = chargeIn(r, year, m)
      if (!charge) continue
      recurringInPeriod += charge.amount
      addTo(byCategory, r.categoryId, charge.amount)
      addTo(byPayment, r.paymentMethodId, charge.amount)
      if (charge.date <= cutoff) {
        recurringToDate += charge.amount
        addTo(byCategoryToDate, r.categoryId, charge.amount)
        addTo(byPaymentToDate, r.paymentMethodId, charge.amount)
      }
    }
  }

  const incomes = inYear(data.incomes, year)
  const totalIncome = sum(incomes.map((i) => i.amount))
  const oneTimeTotal = sum(oneTime.map((e) => e.amount))
  const totalExpenses = oneTimeTotal + recurringInPeriod

  const incomeToDate = sum(incomes.filter((i) => i.date <= cutoff).map((i) => i.amount))
  const oneTimeToDate = sum(oneTime.filter((e) => e.date <= cutoff).map((e) => e.amount))
  const expensesToDate = oneTimeToDate + recurringToDate
  const projectedIncome = sum([...incomeByMonth(data, year, today).values()].map((v) => v.income))

  return {
    periodStartMonth: start,
    totalIncome,
    oneTimeTotal,
    recurringInPeriod,
    totalExpenses,
    incomeToDate,
    expensesToDate,
    oneTimeToDate,
    recurringToDate,
    balanceToDate: incomeToDate - expensesToDate,
    projectedIncome,
    projectedBalance: projectedIncome - totalExpenses,
    monthlyRecurring: sum(data.recurringExpenses.filter((r) => isActiveInYear(r, year)).map(monthlyEquivalent)),
    byCategory: sortedTotals(byCategory),
    byPaymentMethod: sortedTotals(byPayment),
    byCategoryToDate: sortedTotals(byCategoryToDate),
    byPaymentMethodToDate: sortedTotals(byPaymentToDate),
  }
}

/** Dove sta un mese rispetto a oggi: passato (tutto avvenuto), corrente o futuro (tutto da avvenire). */
export type MonthTiming = 'past' | 'current' | 'future'

export interface MonthSummary {
  timing: MonthTiming
  /** Tutto il mese, comprese le uscite con data futura e gli addebiti non ancora arrivati. */
  income: Cents
  expenses: Cents
  balance: Cents
  oneTimeTotal: Cents
  recurringInMonth: Cents
  byCategory: TagTotal[]
  byPaymentMethod: TagTotal[]
  /** Solo ciò che è già avvenuto: per un mese passato coincide con il totale, per uno futuro è zero. */
  incomeToDate: Cents
  expensesToDate: Cents
  /** Le due parti di `expensesToDate`: spese una tantum e addebiti ricorrenti già avvenuti. */
  oneTimeToDate: Cents
  recurringToDate: Cents
  balanceToDate: Cents
  byCategoryToDate: TagTotal[]
  byPaymentMethodToDate: TagTotal[]
  /** Entrate del mese più, se attivata, la stima (solo per il mese corrente e quelli futuri). */
  projectedIncome: Cents
  /** Saldo a fine mese: entrate previste meno tutte le uscite del mese (simulazioni escluse, come per l'anno). */
  projectedBalance: Cents
}

/**
 * Riepilogo completo di un singolo mese (0–11) in un dato anno:
 * entrate del mese, uscite (una tantum + ricorrenti), saldo netto e ripartizioni,
 * sia per tutto il mese sia solo per ciò che è già avvenuto rispetto a oggi.
 */
export function monthSummary(data: FinanceData, year: number, month: number, today: string = todayIso()): MonthSummary {
  const t = parseIsoDate(today)
  const key = monthIndex(year, month)
  const now = monthIndex(t.year, t.month)
  const timing: MonthTiming = key < now ? 'past' : key > now ? 'future' : 'current'
  // Ultimo giorno già avvenuto nel mese: per un mese futuro nessuno.
  const cutoff = timing === 'past' ? '9999-12-31' : timing === 'current' ? today : '0000-01-01'

  const breakdown = monthBreakdown(data, year, month)
  const breakdownToDate = monthBreakdown(data, year, month, cutoff)

  const inMonth = <T extends { date: string }>(items: T[]) =>
    items.filter((i) => {
      const d = parseIsoDate(i.date)
      return d.year === year && d.month === month
    })
  const incomes = inMonth(data.incomes)
  const income = sum(incomes.map((i) => i.amount))
  const incomeToDate = sum(incomes.filter((i) => i.date <= cutoff).map((i) => i.amount))
  const oneTime = inMonth(data.oneTimeExpenses)
  const oneTimeTotal = sum(oneTime.map((e) => e.amount))
  const oneTimeToDate = sum(oneTime.filter((e) => e.date <= cutoff).map((e) => e.amount))

  const expenses = breakdown.totalExpenses
  const expensesToDate = breakdownToDate.totalExpenses
  const projectedIncome = incomeByMonth(data, year, today).get(month)?.income ?? income

  return {
    timing,
    income,
    expenses,
    balance: income - expenses,
    oneTimeTotal,
    recurringInMonth: expenses - oneTimeTotal,
    byCategory: breakdown.byCategory,
    byPaymentMethod: breakdown.byPaymentMethod,
    incomeToDate,
    expensesToDate,
    oneTimeToDate,
    recurringToDate: expensesToDate - oneTimeToDate,
    balanceToDate: incomeToDate - expensesToDate,
    byCategoryToDate: breakdownToDate.byCategory,
    byPaymentMethodToDate: breakdownToDate.byPaymentMethod,
    projectedIncome,
    projectedBalance: projectedIncome - expenses,
  }
}

export interface VariableSpending {
  /** Mese di oggi (0–11). */
  month: number
  /** Spese una tantum del mese di oggi. */
  total: Cents
  /** Solo quelle con data fino a oggi: il mese non è ancora finito. */
  toDate: Cents
  /** Media mensile delle spese una tantum dei mesi precedenti dell'anno, o null se non ce ne sono. */
  previousAverage: Cents | null
}

/**
 * Spese variabili (una tantum) del mese di oggi, da confrontare con la media dei mesi precedenti dell'anno.
 * I mesi contano dal primo movimento registrato: quelli prima dell'inizio dell'uso dell'app non fanno media.
 */
export function variableSpending(data: FinanceData, today: string): VariableSpending {
  const t = parseIsoDate(today)
  const oneTime = inYear(data.oneTimeExpenses, t.year)
  const ofMonth = (m: number) => sum(oneTime.filter((e) => parseIsoDate(e.date).month === m).map((e) => e.amount))
  const previous: Cents[] = []
  // Senza alcun movimento nell'anno non c'è un "primo mese" da cui far partire la media.
  const hasMovements = oneTime.length > 0 || inYear(data.incomes, t.year).length > 0
  if (hasMovements) for (let m = periodStartMonth(data, t.year); m < t.month; m++) previous.push(ofMonth(m))
  return {
    month: t.month,
    total: ofMonth(t.month),
    toDate: sum(oneTime.filter((e) => e.date <= today && parseIsoDate(e.date).month === t.month).map((e) => e.amount)),
    previousAverage: previous.length ? Math.round(sum(previous) / previous.length) : null,
  }
}

export function loanStatus(loan: Loan): { repaid: Cents; remaining: Cents } {
  const repaid = sum(loan.repayments.map((r) => r.amount))
  return { repaid, remaining: loan.amount - repaid }
}

/** Anni per cui esistono dati, più l'anno corrente. */
export function availableYears(data: FinanceData, currentYear: number): number[] {
  const years = new Set<number>([currentYear])
  for (const i of [...data.oneTimeExpenses, ...data.incomes, ...data.loans]) years.add(yearOf(i.date))
  for (const s of data.simulations) years.add(s.year)
  for (const r of data.recurringExpenses) years.add(yearOf(r.startDate))
  return [...years].sort((a, b) => a - b)
}
