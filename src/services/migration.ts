import type {
  BudgetSettings,
  FinanceData,
  ForecastSettings,
  Frequency,
  Id,
  Income,
  IsoDate,
  LastBackup,
  Loan,
  OneTimeExpense,
  QuickExpense,
  RecurringExpense,
  Repayment,
  SavingsGoal,
  SavingsMovement,
  Simulation,
  Tag,
} from '@/types/models'
import { CURRENT_SCHEMA_VERSION, MAX_DEVICE_NAME } from '@/types/models'
import { defaultBudgetSettings, defaultForecastSettings } from '@/domain/defaults'
import { normalizeNotifications } from '@/domain/notifications'
import { FREQUENCIES, normalizeExceptions } from '@/domain/recurrence'
import { pickUniqueColor } from '@/utils/colors'
import { isValidIsoDate, todayIso } from '@/utils/dates'
import { newId } from '@/utils/id'

export class BackupFormatError extends Error {}

/**
 * Dati salvati da una versione più nuova dell'app (formato con un numero più alto di quello che questa conosce).
 * Vanno rifiutati, non interpretati: letti come un formato vecchio perderebbero campi, e rimandati al server
 * li cancellerebbero anche sugli altri dispositivi.
 */
export class NewerFormatError extends BackupFormatError {
  constructor(version: number) {
    super(`data format ${version} is newer than this app`)
    this.name = 'NewerFormatError'
  }
}

type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : fallback)
const date = (v: unknown, fallback: IsoDate): IsoDate => (isValidIsoDate(v) ? v : fallback)
const id = (v: unknown): Id => (typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : newId())
const isHexColor = (v: unknown): v is string => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)

/** Gli importi v1 sono euro decimali, quelli v2 centesimi interi. */
const eurosToCents = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? Math.round(n * 100) : 0
}
const cents = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null)

/** Raccoglie categorie/metodi per nome e crea al volo quelli citati ma non più esistenti. */
class TagRegistry {
  readonly tags: Tag[] = []
  private byName = new Map<string, Tag>()

  constructor(source: unknown) {
    for (const entry of arr(source)) {
      const name = isObj(entry) ? str(entry.name).trim() : str(entry).trim()
      if (!name || this.byName.has(name.toLocaleLowerCase())) continue
      const color = isObj(entry) && isHexColor(entry.color) ? entry.color : undefined
      this.add(name, color)
    }
  }

  private add(name: string, color?: string): Tag {
    const tag: Tag = { id: newId(), name, color: color ?? pickUniqueColor(this.tags.map((t) => t.color)) }
    this.tags.push(tag)
    this.byName.set(name.toLocaleLowerCase(), tag)
    return tag
  }

  resolve(name: unknown, fallbackName: string): Id {
    const n = str(name).trim() || fallbackName
    // "PayPal" e "Paypal" sono lo stesso metodo: il prototipo non lo garantiva.
    return (this.byName.get(n.toLocaleLowerCase()) ?? this.add(n)).id
  }
}

const V1_FREQUENCIES: Record<string, Frequency> = {
  Monthly: 'monthly',
  Quarterly: 'quarterly',
  'Semi-annual': 'semiannual',
  Annual: 'annual',
}

/** Converte i dati del prototipo HTML (backup JSON o localStorage) nel formato corrente. */
export function migrateV1(raw: Obj): FinanceData {
  const categories = new TagRegistry(raw.categories)
  const payments = new TagRegistry(raw.paymentMethods)
  const data: FinanceData = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    categories: categories.tags,
    paymentMethods: payments.tags,
    tags: [],
    oneTimeExpenses: [],
    recurringExpenses: [],
    incomes: [],
    loans: [],
    simulations: [],
    forecast: defaultForecastSettings(),
    budget: defaultBudgetSettings(),
    savingsGoals: [],
    savingsMovements: [],
    quickExpenses: [],
  }
  const seenRecurring = new Set<Id>()
  const years = isObj(raw.years) ? raw.years : {}

  for (const yearKey of Object.keys(years).sort()) {
    const yd = years[yearKey]
    if (!isObj(yd)) continue
    const year = Number(yearKey) || new Date().getFullYear()
    const firstOfYear = `${year}-01-01`

    for (const e of arr(yd.oneTimeExpenses).filter(isObj)) {
      data.oneTimeExpenses.push({
        id: id(e.id),
        name: str(e.name),
        amount: eurosToCents(e.amount),
        date: date(e.date, firstOfYear),
        categoryId: categories.resolve(e.category, 'Other'),
        paymentMethodId: payments.resolve(e.payment, 'Other'),
        notes: str(e.notes),
        tagIds: [],
      })
    }

    for (const e of arr(yd.recurringExpenses).filter(isObj)) {
      const rid = id(e.id)
      if (seenRecurring.has(rid)) continue
      seenRecurring.add(rid)
      data.recurringExpenses.push({
        id: rid,
        name: str(e.name),
        amount: eurosToCents(e.amount),
        frequency: V1_FREQUENCIES[str(e.frequency)] ?? 'monthly',
        // Nel prototipo le ricorrenze valevano per tutto l'anno in cui erano inserite.
        startDate: firstOfYear,
        endDate: null,
        categoryId: categories.resolve(e.category, 'Other'),
        paymentMethodId: payments.resolve(e.payment, 'Other'),
      })
    }

    for (const e of arr(yd.incomes).filter(isObj)) {
      data.incomes.push({
        id: id(e.id),
        name: str(e.name),
        amount: eurosToCents(e.amount),
        date: date(e.date, firstOfYear),
        categoryId: categories.resolve(e.category, 'Other'),
        paymentMethodId: payments.resolve(e.payment, 'Other'),
        notes: str(e.notes),
        tagIds: [],
      })
    }

    for (const s of arr(yd.simulations).filter(isObj)) {
      const month = Number(s.monthIndex)
      data.simulations.push({
        id: id(s.id),
        name: str(s.name),
        amount: eurosToCents(s.amount),
        year,
        month: Number.isInteger(month) && month >= 0 && month < 12 ? month : 0,
      })
    }

    for (const l of arr(yd.loans).filter(isObj)) {
      const loanDate = date(l.date, firstOfYear)
      data.loans.push({
        id: id(l.id),
        name: str(l.name),
        amount: eurosToCents(l.amount),
        type: l.type === 'received' ? 'received' : 'given',
        date: loanDate,
        notes: str(l.notes),
        repayments: arr(l.repayments)
          .filter(isObj)
          .map((r) => ({ id: id(r.id), amount: eurosToCents(r.amount), date: date(r.date, loanDate) })),
      })
    }
  }
  return data
}

function normalizeTags(source: unknown): Tag[] {
  const tags: Tag[] = []
  for (const t of arr(source).filter(isObj)) {
    const name = str(t.name).trim()
    if (!name || tags.some((x) => x.name === name)) continue
    tags.push({ id: id(t.id), name, color: isHexColor(t.color) ? t.color : pickUniqueColor(tags.map((x) => x.color)) })
  }
  return tags
}

/** Valida un backup v2: le voci malformate vengono scartate invece di corrompere i dati. */
function normalizeForecast(raw: unknown): ForecastSettings {
  const defaults = defaultForecastSettings()
  if (!isObj(raw)) return defaults
  // Finché l'utente non ha scelto di persona, la stima è accesa (i dati salvati prima avevano "spenta" di serie).
  const chosen = raw.estimateChosen === true
  return {
    estimateIncome: chosen ? raw.estimateIncome === true : true,
    incomeCategoryIds: arr(raw.incomeCategoryIds).filter((x): x is string => typeof x === 'string'),
    ...(chosen ? { estimateChosen: true } : {}),
  }
}

/** Tiene solo i limiti positivi di categorie che esistono ancora. */
function normalizeBudget(raw: unknown, categories: Tag[]): BudgetSettings {
  if (!isObj(raw) || !isObj(raw.limits)) return defaultBudgetSettings()
  const known = new Set(categories.map((c) => c.id))
  const entries: [string, number][] = []
  for (const [categoryId, value] of Object.entries(raw.limits)) {
    const amount = cents(value)
    if (known.has(categoryId) && amount !== null && amount > 0) entries.push([categoryId, amount])
  }
  return { limits: Object.fromEntries(entries) }
}

function normalizeLastBackup(raw: unknown): LastBackup | null {
  if (!isObj(raw) || typeof raw.at !== 'string' || typeof raw.hash !== 'string' || !raw.hash) return null
  if (Number.isNaN(new Date(raw.at).getTime())) return null
  const deviceName = str(raw.deviceName).trim().slice(0, MAX_DEVICE_NAME).trim()
  return {
    at: raw.at,
    hash: raw.hash,
    ...(typeof raw.deviceId === 'string' && raw.deviceId ? { deviceId: raw.deviceId } : {}),
    ...(deviceName ? { deviceName } : {}),
  }
}

function normalizeV2(raw: Obj): FinanceData {
  const lastBackup = normalizeLastBackup(raw.lastBackup)
  const today = todayIso()
  const categories = normalizeTags(raw.categories)
  const valid = <T>(items: unknown, map: (o: Obj) => T | null): T[] =>
    arr(items)
      .filter(isObj)
      .map(map)
      .filter((x): x is T => x !== null)

  // Salvadanai: i dati salvati prima dei movimenti avevano solo `currentAmount` sul salvadanaio. Diventa un
  // movimento iniziale con un id fisso, così due dispositivi che convertono lo stesso salvadanaio non lo contano due volte.
  const legacyAmounts = new Map<string, number>()
  const savingsGoals = valid<SavingsGoal>(raw.savingsGoals, (o) => {
    const targetAmount = cents(o.targetAmount)
    if (targetAmount === null || targetAmount <= 0) return null
    const goal: SavingsGoal = {
      id: id(o.id),
      name: str(o.name),
      targetAmount,
      targetDate: date(o.targetDate, today),
      ...(isHexColor(o.color) ? { color: o.color } : {}),
      ...(typeof o.notes === 'string' && o.notes ? { notes: str(o.notes) } : {}),
    }
    const legacy = cents(o.currentAmount)
    if (legacy !== null && legacy > 0) legacyAmounts.set(goal.id, legacy)
    return goal
  })
  const goalIds = new Set(savingsGoals.map((g) => g.id))
  const savingsMovements = valid<SavingsMovement>(raw.savingsMovements, (o) => {
    const amount = cents(o.amount)
    const goalId = str(o.goalId)
    if (amount === null || amount === 0 || !goalIds.has(goalId)) return null
    return { id: id(o.id), goalId, date: date(o.date, today), amount }
  })
  for (const [goalId, amount] of legacyAmounts) {
    if (!savingsMovements.some((m) => m.goalId === goalId)) {
      savingsMovements.push({ id: `${goalId}-iniziale`, goalId, date: today, amount })
    }
  }

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    categories,
    paymentMethods: normalizeTags(raw.paymentMethods),
    tags: normalizeTags(raw.tags),
    oneTimeExpenses: valid<OneTimeExpense>(raw.oneTimeExpenses, (o) => {
      const amount = cents(o.amount)
      if (amount === null || !isValidIsoDate(o.date)) return null
      return {
        id: id(o.id),
        name: str(o.name),
        amount,
        date: o.date,
        categoryId: str(o.categoryId),
        paymentMethodId: str(o.paymentMethodId),
        notes: str(o.notes),
        tagIds: Array.isArray(o.tagIds) ? o.tagIds.filter((x): x is string => typeof x === 'string') : [],
      }
    }),
    recurringExpenses: valid<RecurringExpense>(raw.recurringExpenses, (o) => {
      const amount = cents(o.amount)
      if (amount === null || !isValidIsoDate(o.startDate)) return null
      const notifications = normalizeNotifications(o.notifications)
      const exceptions = normalizeExceptions(o.exceptions)
      return {
        id: id(o.id),
        name: str(o.name),
        amount,
        frequency: FREQUENCIES.includes(o.frequency as Frequency) ? (o.frequency as Frequency) : 'monthly',
        startDate: o.startDate,
        endDate: isValidIsoDate(o.endDate) ? o.endDate : null,
        categoryId: str(o.categoryId),
        paymentMethodId: str(o.paymentMethodId),
        ...(typeof o.seriesId === 'string' && o.seriesId ? { seriesId: o.seriesId } : {}),
        ...(exceptions.length ? { exceptions } : {}),
        ...(notifications.length ? { notifications } : {}),
      }
    }),
    incomes: valid<Income>(raw.incomes, (o) => {
      const amount = cents(o.amount)
      if (amount === null || !isValidIsoDate(o.date)) return null
      return {
        id: id(o.id),
        name: str(o.name),
        amount,
        date: o.date,
        categoryId: str(o.categoryId),
        paymentMethodId: str(o.paymentMethodId),
        notes: str(o.notes),
        tagIds: Array.isArray(o.tagIds) ? o.tagIds.filter((x): x is string => typeof x === 'string') : [],
      }
    }),
    loans: valid<Loan>(raw.loans, (o) => {
      const amount = cents(o.amount)
      if (amount === null) return null
      return {
        id: id(o.id),
        name: str(o.name),
        amount,
        type: o.type === 'received' ? 'received' : 'given',
        date: date(o.date, today),
        notes: str(o.notes),
        repayments: valid<Repayment>(o.repayments, (r) => {
          const a = cents(r.amount)
          return a === null ? null : { id: id(r.id), amount: a, date: date(r.date, today) }
        }),
      }
    }),
    simulations: valid<Simulation>(raw.simulations, (o) => {
      const amount = cents(o.amount)
      const year = Number(o.year)
      const month = Number(o.month)
      if (amount === null || !Number.isInteger(year) || !Number.isInteger(month) || month < 0 || month > 11) return null
      return { id: id(o.id), name: str(o.name), amount, year, month }
    }),
    forecast: normalizeForecast(raw.forecast),
    budget: normalizeBudget(raw.budget, categories),
    savingsGoals,
    savingsMovements,
    quickExpenses: valid<QuickExpense>(raw.quickExpenses, (o) => {
      const name = str(o.name).trim()
      if (!name) return null
      let amount: number | undefined
      if (o.amount !== undefined && o.amount !== null) {
        const parsed = cents(o.amount)
        if (parsed === null || parsed <= 0) return null
        amount = parsed
      }
      return {
        id: id(o.id),
        name,
        ...(amount !== undefined ? { amount } : {}),
        categoryId: str(o.categoryId),
        paymentMethodId: str(o.paymentMethodId),
        notes: str(o.notes),
        tagIds: Array.isArray(o.tagIds) ? o.tagIds.filter((x): x is string => typeof x === 'string') : [],
      }
    }),
    ...(lastBackup ? { lastBackup } : {}),
  }
}

/**
 * Accetta qualsiasi formato di dati noto e lo porta allo schema corrente:
 * - formato 2 e 3 dell'app (il 3 ha in più solo campi facoltativi: lo stesso `normalizeV2` li legge tutti e due e
 *   scrive il 3);
 * - prototipo multi-anno (`finances_tracker_multiyr`, con `years`);
 * - prototipo mono-anno più vecchio (`finances_tracker_2026`).
 */
export function parseBackup(raw: unknown): FinanceData {
  if (!isObj(raw)) throw new BackupFormatError('not an object')
  if (typeof raw.schemaVersion === 'number' && raw.schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new NewerFormatError(raw.schemaVersion)
  }
  if (raw.schemaVersion === 2 || raw.schemaVersion === 3) return normalizeV2(raw)
  if (isObj(raw.years)) return migrateV1(raw)
  if (Array.isArray(raw.oneTimeExpenses)) {
    return migrateV1({ categories: raw.categories, paymentMethods: raw.paymentMethods, years: { '2026': raw } })
  }
  throw new BackupFormatError('unknown format')
}
