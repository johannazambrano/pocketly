import type { Cents, FinanceData, Id } from '@/types/models'
import { monthIndex, parseIsoDate } from '@/utils/dates'
import { chargeIn } from '../recurrence'

export interface UpcomingCharge {
  /** Chiave unica nell'elenco: un addebito ricorrente compare una volta per scadenza. */
  key: string
  id: Id
  source: 'recurring' | 'oneTime'
  name: string
  amount: Cents
  date: string
  /** Per un addebito ricorrente: la sua data secondo la serie, che lo identifica (vedi `RecurringException`). */
  original?: string
  daysLeft: number
}

/**
 * Tutto ciò che deve ancora uscire dopo oggi e fino a `until` compreso: ogni scadenza delle spese ricorrenti e le
 * spese variabili già registrate con una data futura. Ciò che ha la data di oggi è escluso, perché le cifre "a oggi"
 * lo contano già come avvenuto. Così, sul mese in corso, la somma coincide con "ancora in arrivo".
 */
export function upcomingCharges(data: FinanceData, today: string, until: string): UpcomingCharge[] {
  const t = parseIsoDate(today)
  const u = parseIsoDate(until)
  const todayMs = Date.UTC(t.year, t.month, t.day)
  const daysLeft = (iso: string) => {
    const d = parseIsoDate(iso)
    return Math.round((Date.UTC(d.year, d.month, d.day) - todayMs) / 86_400_000)
  }
  const result: UpcomingCharge[] = []
  for (const r of data.recurringExpenses) {
    for (let abs = monthIndex(t.year, t.month); abs <= monthIndex(u.year, u.month); abs++) {
      const charge = chargeIn(r, Math.floor(abs / 12), abs % 12)
      if (!charge || charge.date <= today || charge.date > until) continue
      result.push({
        key: `r-${r.id}-${charge.original}`,
        id: r.id,
        source: 'recurring',
        name: r.name,
        amount: charge.amount,
        date: charge.date,
        original: charge.original,
        daysLeft: daysLeft(charge.date),
      })
    }
  }
  for (const e of data.oneTimeExpenses) {
    if (e.date <= today || e.date > until) continue
    result.push({ key: `o-${e.id}`, id: e.id, source: 'oneTime', name: e.name, amount: e.amount, date: e.date, daysLeft: daysLeft(e.date) })
  }
  return result.sort((a, b) => (a.date === b.date ? a.name.localeCompare(b.name) : a.date < b.date ? -1 : 1))
}
