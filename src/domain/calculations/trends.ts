import type { Cents, FinanceData, Id, IsoDate } from '@/types/models'
import { lastDayOfMonth, parseIsoDate, toIsoDate } from '@/utils/dates'
import { chargeIn } from '../recurrence'
import { savedBetween } from '../savings'
import { periodStartMonth, sum, type TagTotal } from './shared'
import { monthSummary } from './summary'

/** Un valore rispetto alla sua media: sopra, in linea (entro il 10% della media) o sotto. */
export type Verdict = 'above' | 'inline' | 'below'

export function compareToAverage(value: Cents, average: Cents, tolerance = 0.1): Verdict {
  const margin = Math.abs(average) * tolerance
  if (value > average + margin) return 'above'
  if (value < average - margin) return 'below'
  return 'inline'
}

/**
 * Il risultato di un mese come lo mostra la cifra grande della Dashboard: entrate meno uscite, meno quanto è andato nei
 * salvadanai (`PKT-19`, i versamenti contano come uscite e i prelievi come entrate).
 */
export function monthBalanceAfterSavings(data: FinanceData, year: number, month: number, today: string): Cents {
  const saved = savedBetween(data.savingsMovements ?? [], toIsoDate(year, month, 1), lastDayOfMonth(year, month), today)
  return monthSummary(data, year, month, today).balance - saved
}

/**
 * La media del risultato (entrate meno uscite, meno quanto messo nei salvadanai) dei mesi dell'anno prima di `month`,
 * dal primo mese con movimenti: lo stesso conto della cifra grande della Dashboard, così il confronto è alla pari.
 * Null se non ci sono mesi precedenti da confrontare.
 */
export function averageBalanceBefore(data: FinanceData, year: number, month: number, today: string): Cents | null {
  const balances: Cents[] = []
  for (let m = periodStartMonth(data, year); m < month; m++) balances.push(monthBalanceAfterSavings(data, year, m, today))
  return balances.length ? Math.round(sum(balances) / balances.length) : null
}

/**
 * Com'è andato un mese rispetto alla media dei mesi precedenti dell'anno. Le due parti del confronto tolgono i
 * salvadanai allo stesso modo, così la frase sotto la cifra grande parla della cifra che si vede. Null se non ci sono
 * mesi precedenti.
 */
export function balanceVsAverage(
  data: FinanceData,
  year: number,
  month: number,
  today: string,
): { verdict: Verdict; average: Cents } | null {
  const average = averageBalanceBefore(data, year, month, today)
  if (average === null) return null
  return { verdict: compareToAverage(monthBalanceAfterSavings(data, year, month, today), average), average }
}

export interface TagTrendInfo {
  /** La media mensile dei mesi precedenti dello stesso anno. */
  previousAverage: Cents
  /**
   * Il valore di riferimento per il confronto: per il mese in corso è il ritmo atteso a oggi
   * (`pace`), per un mese passato è l'intera media precedente (`previousAverage`).
   */
  baseline: Cents
  /** Il verdetto: 'above' (speso più del solito), 'inline' (in linea, ±10%), 'below' (speso meno del solito). */
  verdict: Verdict
  /** Differenza percentuale rispetto al riferimento. */
  diffPercent: number
  /** True se il confronto è sul ritmo del mese in corso (proporzionato al giorno di oggi). */
  isPace: boolean
}

/**
 * Calcola per ciascun tag (categoria o metodo) il confronto tra l'importo del mese e la media dei mesi precedenti.
 * - La media parte dal primo mese dell'anno in cui il tag ha avuto spese: un abbonamento iniziato a maggio non
 *   fa media sui mesi da gennaio ad aprile.
 * - Mese passato: il totale del mese contro la media mensile.
 * - Mese in corso: l'importo a oggi contro quello che di solito c'era allo stesso giorno. Le spese variabili si
 *   proporzionano ai giorni passati (`pace`); gli addebiti ricorrenti contano per intero se di solito arrivano
 *   entro il giorno di oggi, altrimenti no. Così l'affitto addebitato il 1° non sembra "sopra il ritmo" il giorno 3.
 * - Mesi futuri, anno intero o nessun mese precedente: mappa vuota.
 */
export function tagTrends(
  data: FinanceData,
  year: number,
  month: number | 'all',
  field: 'categoryId' | 'paymentMethodId',
  totals: TagTotal[],
  today: IsoDate,
): Map<Id, TagTrendInfo> {
  const result = new Map<Id, TagTrendInfo>()
  if (month === 'all' || totals.length === 0) return result

  const t = parseIsoDate(today)
  const key = year * 12 + month
  const now = t.year * 12 + t.month
  if (key > now) return result

  const start = periodStartMonth(data, year)
  if (month <= start) return result

  const isCurrentMonth = key === now
  let paceFraction = 1
  if (isCurrentMonth) {
    const daysInMonth = parseIsoDate(lastDayOfMonth(t.year, t.month)).day
    paceFraction = Math.min(t.day, daysInMonth) / daysInMonth
  }

  // Per ogni tag: primo mese con spese, totale dei mesi precedenti, e la parte da confrontare
  // (variabili e ricorrenti separate, per il mese in corso).
  interface Previous { first: number; full: Cents; variable: Cents; recurring: Cents }
  const prev = new Map<Id, Previous>()
  const add = (id: Id, m: number, full: Cents, variable: Cents, recurring: Cents) => {
    const p = prev.get(id) ?? { first: m, full: 0, variable: 0, recurring: 0 }
    p.first = Math.min(p.first, m)
    p.full += full
    p.variable += variable
    p.recurring += recurring
    prev.set(id, p)
  }
  for (const e of data.oneTimeExpenses) {
    const d = parseIsoDate(e.date)
    if (d.year === year && d.month >= start && d.month < month) add(e[field], d.month, e.amount, e.amount, 0)
  }
  for (const r of data.recurringExpenses) {
    for (let m = start; m < month; m++) {
      const charge = chargeIn(r, year, m)
      if (!charge) continue
      const byToday = !isCurrentMonth || parseIsoDate(charge.date).day <= t.day
      add(r[field], m, charge.amount, 0, byToday ? charge.amount : 0)
    }
  }

  for (const row of totals) {
    const p = prev.get(row.id)
    if (!p || p.full <= 0) continue
    const monthsCount = month - p.first

    const previousAverage = Math.round(p.full / monthsCount)
    if (previousAverage <= 0) continue

    const baseline = isCurrentMonth
      ? Math.round((p.variable * paceFraction + p.recurring) / monthsCount)
      : previousAverage
    if (baseline <= 0) continue
    const verdict = compareToAverage(row.total, baseline)
    const diffPercent = Math.round(((row.total - baseline) / baseline) * 100)

    result.set(row.id, {
      previousAverage,
      baseline,
      verdict,
      diffPercent,
      isPace: isCurrentMonth,
    })
  }

  return result
}
