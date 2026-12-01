import type { Cents, IsoDate } from '@/types/models'
import { lastDayOfMonth, parseIsoDate, toIsoDate } from '@/utils/dates'
import type { MonthSummary, TagTotal, UpcomingCharge, YearSummary } from './calculations'

/**
 * Le cifre della Dashboard per il periodo guardato (un mese o l'anno), senza testi: `useDashboardPanel` le traduce
 * nel riquadro del saldo. Una sola regola per tutte: le cifre contano ciò che è già avvenuto, la previsione dice dove
 * si arriverà. Un mese passato è tutto avvenuto; uno futuro mostra ciò che è programmato.
 */

/** Quale cifra grande mostra il riquadro (vedi `mainFigureKind`). */
export type MainFigureKind = 'future' | 'projected' | 'month' | 'year'

export interface PeriodFigures {
  /** Entrate e uscite mostrate: fino a oggi per il periodo in corso, tutto il periodo altrimenti. */
  income: Cents
  expenses: Cents
  /** Entrate che devono ancora arrivare da qui alla fine del periodo; `estimated` è la parte solo stimata. */
  incomeAhead: { toCome: Cents; estimated: Cents }
  /** Uscite ancora in arrivo fino alla fine del periodo (per un mese futuro, tutte quelle programmate). */
  expensesAhead: Cents
  /** Il risultato fino a oggi (o finale per un periodo passato), al netto di quanto è andato nei salvadanai. */
  balance: Cents
  /** Il previsto a fine periodo, al netto dei salvadanai; null per un periodo passato, dove coinciderebbe col saldo. */
  projected: Cents | null
  /**
   * La cifra grande è positiva solo grazie alla stima (senza sarebbe sotto zero): allora resta in colore neutro. Il blu
   * vuol dire "va bene" e non deve prometterlo su soldi non ancora arrivati.
   */
  estimateDecisive: boolean
  /** Le due parti delle uscite mostrate: addebiti ricorrenti e spese variabili. */
  recurring: Cents
  variable: Cents
  /** Le ripartizioni seguono la stessa regola delle uscite, così la somma delle righe torna. */
  byCategory: TagTotal[]
  byPaymentMethod: TagTotal[]
}

/**
 * Le cifre del periodo. `month` è il riepilogo del mese scelto, o null guardando l'anno; `isPastYear` vale per l'anno.
 * `savedInPeriod` è quanto è andato nei salvadanai nel periodo (prelievi in meno, `PKT-19`): i soldi messi da parte non
 * sono più disponibili, quindi saldo e previsto li tolgono come un'uscita. Entrate, uscite e ripartizioni no.
 */
export function periodFigures(
  year: YearSummary,
  month: MonthSummary | null,
  isPastYear: boolean,
  savedInPeriod: Cents,
): PeriodFigures {
  if (month) {
    const toDate = month.timing === 'current'
    const projected = month.timing === 'past' ? null : month.projectedBalance - savedInPeriod
    let incomeAhead = { toCome: 0, estimated: 0 }
    if (month.timing !== 'past') {
      const from = month.timing === 'future' ? month.income : month.incomeToDate
      incomeAhead = {
        toCome: Math.max(0, month.projectedIncome - from),
        estimated: Math.max(0, month.projectedIncome - month.income),
      }
    }
    return {
      income: toDate ? month.incomeToDate : month.income,
      expenses: toDate ? month.expensesToDate : month.expenses,
      incomeAhead,
      expensesAhead: month.timing === 'future' ? month.expenses : month.expenses - month.expensesToDate,
      balance: (toDate ? month.balanceToDate : month.balance) - savedInPeriod,
      projected,
      estimateDecisive: isEstimateDecisive(projected, incomeAhead.estimated),
      recurring: toDate ? month.recurringToDate : month.recurringInMonth,
      variable: toDate ? month.oneTimeToDate : month.oneTimeTotal,
      byCategory: toDate ? month.byCategoryToDate : month.byCategory,
      byPaymentMethod: toDate ? month.byPaymentMethodToDate : month.byPaymentMethod,
    }
  }
  const projected = isPastYear ? null : year.projectedBalance - savedInPeriod
  const incomeAhead = isPastYear
    ? { toCome: 0, estimated: 0 }
    : {
        toCome: Math.max(0, year.projectedIncome - year.incomeToDate),
        estimated: Math.max(0, year.projectedIncome - year.totalIncome),
      }
  return {
    income: year.incomeToDate,
    expenses: year.expensesToDate,
    incomeAhead,
    expensesAhead: year.totalExpenses - year.expensesToDate,
    balance: year.balanceToDate - savedInPeriod,
    projected,
    estimateDecisive: isEstimateDecisive(projected, incomeAhead.estimated),
    recurring: year.recurringToDate,
    variable: year.oneTimeToDate,
    byCategory: year.byCategoryToDate,
    byPaymentMethod: year.byPaymentMethodToDate,
  }
}

function isEstimateDecisive(projected: Cents | null, estimated: Cents): boolean {
  return projected !== null && estimated > 0 && projected >= 0 && projected - estimated < 0
}

/**
 * La cifra grande del riquadro, la risposta a "dove arriverò":
 * - `future`: un mese futuro mostra sempre il previsto (non c'è un "oggi");
 * - `projected`: anno e mese in corso mostrano il previsto, con il saldo di oggi in una frase sotto;
 * - `month` / `year`: il saldo, per un periodo passato o quando da qui alla fine non cambia più niente.
 * Solo con `future` e `projected` c'è il conto «Come si arriva a questa cifra».
 */
export function mainFigureKind(month: MonthSummary | null, figures: PeriodFigures): MainFigureKind {
  if (month?.timing === 'future' && figures.projected !== null) return 'future'
  if (figures.projected !== null && figures.projected !== figures.balance) return 'projected'
  return month ? 'month' : 'year'
}

/** Il primo e l'ultimo giorno del periodo: un mese (0–11) o tutto l'anno. */
export function periodRange(year: number, month: number | 'all'): { from: IsoDate; to: IsoDate } {
  return {
    from: toIsoDate(year, month === 'all' ? 0 : month, 1),
    to: month === 'all' ? toIsoDate(year, 11, 31) : lastDayOfMonth(year, month),
  }
}

/**
 * La media mensile riportata al punto del mese in cui siamo (giorno di oggi su giorni del mese): metà mese contro un
 * mese intero sarebbe un confronto ingiusto.
 */
export function paceSoFar(average: number, today: IsoDate): number {
  const t = parseIsoDate(today)
  const days = parseIsoDate(lastDayOfMonth(t.year, t.month)).day
  return Math.round((average * t.day) / days)
}

export interface UpcomingMonthGroup {
  /** Mese 0–11. */
  month: number
  /** Totale di tutti gli addebiti del mese, anche di quelli non mostrati. */
  total: Cents
  charges: UpcomingCharge[]
}

/**
 * I prossimi addebiti mostrati, divisi per mese nell'ordine in cui arrivano. Il totale di ogni mese si calcola su
 * `all` (l'elenco intero) in un solo passaggio, così conta anche le righe nascoste da «Mostra tutti».
 */
export function groupUpcomingByMonth(shown: UpcomingCharge[], all: UpcomingCharge[]): UpcomingMonthGroup[] {
  const totals = new Map<number, Cents>()
  for (const c of all) {
    const m = parseIsoDate(c.date).month
    totals.set(m, (totals.get(m) ?? 0) + c.amount)
  }
  const groups: UpcomingMonthGroup[] = []
  for (const c of shown) {
    const m = parseIsoDate(c.date).month
    let g = groups.at(-1)
    if (!g || g.month !== m) {
      g = { month: m, total: totals.get(m) ?? 0, charges: [] }
      groups.push(g)
    }
    g.charges.push(c)
  }
  return groups
}
