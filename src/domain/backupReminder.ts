import type { FinanceData, Id, LastBackup } from '@/types/models'

/** Giorni dopo i quali, se i dati sono cambiati dall'ultimo backup, l'app lo ricorda. */
export const REMINDER_DAYS = 7
/** Quanto tace il promemoria dopo "Più tardi". */
export const SNOOZE_DAYS = 1

/** Quello che resta su questo dispositivo. L'ultimo backup invece sta nei dati (`FinanceData.lastBackup`). */
export interface BackupMeta {
  /** Prima volta che l'app ha avviato il controllo: punto di partenza se non c'è mai stato un backup. */
  startedAt: string
  snoozedUntil: string | null
  /** Riconosce i backup fatti da qui anche quando due dispositivi hanno lo stesso nome. */
  deviceId: Id
  /** Nome scelto dall'utente; assente = nome automatico. */
  deviceName?: string
}

const DAY_MS = 24 * 60 * 60 * 1000

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS)
}

export function daysSince(iso: string, now: Date): number {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return 0
  return Math.max(0, Math.floor((now.getTime() - then) / DAY_MS))
}

/**
 * Vero se c'è almeno un dato inserito dall'utente (le sole categorie predefinite non valgono un backup). Contano
 * anche salvadanai e inserimenti rapidi: chi ha impostato solo quelli li perderebbe con il telefono.
 */
export function hasUserData(data: FinanceData): boolean {
  return (
    data.oneTimeExpenses.length +
    data.incomes.length +
    data.recurringExpenses.length +
    data.loans.length +
    (data.savingsGoals?.length ?? 0) +
    (data.quickExpenses?.length ?? 0) > 0
  )
}

/** I dati senza il promemoria stesso: segnare un backup non è una modifica da salvare. */
export function withoutLastBackup(data: FinanceData): FinanceData {
  const { lastBackup: _, ...rest } = data
  return rest
}

export function newestBackup(a?: LastBackup, b?: LastBackup): LastBackup | undefined {
  if (!a || !b) return a ?? b
  return new Date(b.at).getTime() > new Date(a.at).getTime() ? b : a
}

/** Un backup "nel futuro" di oltre un giorno viene da un orologio sbagliato: non deve zittire il promemoria. */
export function plausibleBackup(last: LastBackup | undefined, now: Date): LastBackup | null {
  return last && new Date(last.at).getTime() <= addDays(now, 1).getTime() ? last : null
}

export function isReminderDue(
  meta: Pick<BackupMeta, 'startedAt' | 'snoozedUntil'>,
  last: LastBackup | null,
  currentHash: string,
  hasData: boolean,
  now: Date,
): boolean {
  if (!hasData) return false
  if (last?.hash === currentHash) return false
  if (meta.snoozedUntil && new Date(meta.snoozedUntil).getTime() > now.getTime()) return false
  return daysSince(last?.at ?? meta.startedAt, now) >= REMINDER_DAYS
}
