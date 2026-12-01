import type { Cents, FinanceData, Id } from '@/types/models'
import { monthIndex, parseIsoDate, todayIso } from '@/utils/dates'
import { chargeIn } from '../recurrence'
import { addTo, cutoffDate, periodStartMonth, sortedTotals, sum, type TagTotal } from './shared'

export interface MonthBreakdown {
  byCategory: TagTotal[]
  byPaymentMethod: TagTotal[]
  totalExpenses: Cents
}

/**
 * Ripartizione delle uscite di un singolo mese (0–11) in un dato anno:
 * spese una tantum con data nel mese + addebiti ricorrenti con scadenza nel mese.
 * Con `cutoff` conta solo ciò che ha data fino a quel giorno compreso.
 */
export function monthBreakdown(data: FinanceData, year: number, month: number, cutoff?: string): MonthBreakdown {
  const byCategory = new Map<Id, Cents>()
  const byPayment = new Map<Id, Cents>()

  for (const e of data.oneTimeExpenses) {
    const d = parseIsoDate(e.date)
    if (d.year === year && d.month === month && (!cutoff || e.date <= cutoff)) {
      addTo(byCategory, e.categoryId, e.amount)
      addTo(byPayment, e.paymentMethodId, e.amount)
    }
  }

  for (const r of data.recurringExpenses) {
    const charge = chargeIn(r, year, month)
    if (charge && (!cutoff || charge.date <= cutoff)) {
      addTo(byCategory, r.categoryId, charge.amount)
      addTo(byPayment, r.paymentMethodId, charge.amount)
    }
  }

  const totals = sortedTotals(byCategory)
  const totalExpenses = sum(totals.map((t) => t.total))

  return {
    byCategory: totals,
    byPaymentMethod: sortedTotals(byPayment),
    totalExpenses,
  }
}

/** Una voce delle ripartizioni della dashboard: una spesa variabile o un addebito di una spesa ricorrente. */
export interface BreakdownItem {
  /** Chiave unica nell'elenco (un addebito ricorrente compare una volta per scadenza). */
  key: string
  source: 'oneTime' | 'recurring'
  sourceId: Id
  date: string
  /** Per un addebito ricorrente: la sua data secondo la serie, che lo identifica (vedi `RecurringException`). */
  original?: string
  name: string
  amount: Cents
}

/**
 * Le voci che compongono una riga di "Spese per categoria" o "Spese per metodo di pagamento", con le stesse regole
 * della dashboard, così la somma coincide con il totale della riga:
 * - anno intero: dal mese di inizio del periodo attivo a dicembre, solo ciò che è avvenuto fino a oggi
 *   (per un anno passato tutto, per uno futuro niente);
 * - mese in corso: solo fino a oggi; mese passato o futuro: tutto il mese, compreso ciò che è solo programmato.
 * Ordinate dalla più recente.
 */
export function breakdownItems(
  data: FinanceData,
  year: number,
  month: number | 'all',
  field: 'categoryId' | 'paymentMethodId',
  tagId: Id,
  today: string = todayIso(),
): BreakdownItem[] {
  let months: number[]
  let cutoff: string
  if (month === 'all') {
    const start = periodStartMonth(data, year)
    months = Array.from({ length: 12 - start }, (_, i) => start + i)
    cutoff = cutoffDate(year, today)
  } else {
    const t = parseIsoDate(today)
    const current = monthIndex(year, month) === monthIndex(t.year, t.month)
    months = [month]
    cutoff = current ? today : '9999-12-31'
  }
  const inMonths = new Set(months)
  const items: BreakdownItem[] = []

  for (const e of data.oneTimeExpenses) {
    if (e[field] !== tagId || e.date > cutoff) continue
    const d = parseIsoDate(e.date)
    if (d.year !== year || !inMonths.has(d.month)) continue
    items.push({ key: `o-${e.id}`, source: 'oneTime', sourceId: e.id, date: e.date, name: e.name, amount: e.amount })
  }
  for (const r of data.recurringExpenses) {
    if (r[field] !== tagId) continue
    for (const m of months) {
      const charge = chargeIn(r, year, m)
      if (!charge || charge.date > cutoff) continue
      items.push({
        key: `r-${r.id}-${charge.original}`,
        source: 'recurring',
        sourceId: r.id,
        date: charge.date,
        original: charge.original,
        name: r.name,
        amount: charge.amount,
      })
    }
  }
  return items.sort((a, b) => (a.date === b.date ? a.name.localeCompare(b.name) : a.date < b.date ? 1 : -1))
}

export interface TagSummaryItem {
  id: Id
  total: Cents
  count: number
}

export interface HasTagsAndAmount {
  amount: Cents
  tagIds?: Id[]
}

/**
 * Calcola il totale e il conteggio delle voci raggruppate per ciascun tag presente.
 * Restituisce i tag ordinati per importo decrescente.
 */
export function tagBreakdown(items: HasTagsAndAmount[]): TagSummaryItem[] {
  const totals = new Map<Id, Cents>()
  const counts = new Map<Id, number>()

  for (const e of items) {
    if (!e.tagIds || e.tagIds.length === 0) continue
    for (const tagId of e.tagIds) {
      totals.set(tagId, (totals.get(tagId) ?? 0) + e.amount)
      counts.set(tagId, (counts.get(tagId) ?? 0) + 1)
    }
  }

  return [...totals.entries()]
    .map(([id, total]) => ({ id, total, count: counts.get(id) ?? 0 }))
    .sort((a, b) => b.total - a.total)
}
