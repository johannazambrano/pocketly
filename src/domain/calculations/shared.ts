import type { Cents, FinanceData, Id } from '@/types/models'
import { parseIsoDate, yearOf } from '@/utils/dates'

/** Pezzi comuni ai moduli di `calculations/`. Fuori da `src/domain/` si importa sempre da `@/domain/calculations`. */

export interface TagTotal {
  id: Id
  total: Cents
}

export const sum = (values: number[]) => values.reduce((acc, v) => acc + v, 0)

export function inYear<T extends { date: string }>(items: T[], year: number): T[] {
  return items.filter((i) => yearOf(i.date) === year)
}

/**
 * Il periodo attivo parte dal mese del primo movimento registrato nell'anno
 * (o da gennaio se non ce ne sono) e arriva a dicembre.
 */
export function periodStartMonth(data: FinanceData, year: number): number {
  const months = [...inYear(data.oneTimeExpenses, year), ...inYear(data.incomes, year)].map(
    (i) => parseIsoDate(i.date).month,
  )
  return months.length ? Math.min(...months) : 0
}

export function addTo(map: Map<Id, Cents>, id: Id, amount: Cents) {
  map.set(id, (map.get(id) ?? 0) + amount)
}

export function sortedTotals(map: Map<Id, Cents>): TagTotal[] {
  return [...map.entries()]
    .filter(([, total]) => total > 0)
    .map(([id, total]) => ({ id, total }))
    .sort((a, b) => b.total - a.total)
}

/** Ultimo giorno già "avvenuto" nell'anno indicato, rispetto a oggi. */
export function cutoffDate(year: number, today: string): string {
  const current = yearOf(today)
  if (year < current) return `${year}-12-31`
  if (year > current) return `${year - 1}-12-31`
  return today
}
