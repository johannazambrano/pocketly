import { defineStore } from 'pinia'
import { computed, ref, watch, type WatchStopHandle } from 'vue'
import type {
  Cents,
  FinanceData,
  ForecastSettings,
  Id,
  Income,
  IsoDate,
  Loan,
  NotificationRule,
  OneTimeExpense,
  QuickExpense,
  RecurringException,
  RecurringExpense,
  Repayment,
  SavingsGoal,
  Simulation,
  Tag,
} from '@/types/models'
import { availableYears, estimateCategoryIds, estimateMonthlyIncome, forecast, monthSummary, tagTrends, type TagTrendInfo, variableSpending, yearSummary } from '@/domain/calculations'
import { normalizeNotifications } from '@/domain/notifications'
import { groupRecurringSeries, isActiveInYear, seriesKey, withException } from '@/domain/recurrence'
import { movementFor, savingsSummary, sortSavingsGoals, withSavedAmounts } from '@/domain/savings'
import { createDefaultData, createEmptyData } from '@/domain/defaults'
import { countTagUsage, sortTagsByName, type TagKind } from '@/domain/tags'
import { LOCALES, i18n } from '@/i18n'
import { deviceDataStore, migrateDefaultDataToVault, setActiveStorageVault, type DataStore } from '@/services/storage'
import { harmonizedColors, pickUniqueColor, randomUniqueColor } from '@/utils/colors'
import { addDays, lastDayOfMonth, parseIsoDate, todayIso, yearOf } from '@/utils/dates'
import { newId } from '@/utils/id'

export type { TagKind }
type WithOptionalId<T extends { id: Id }> = Omit<T, 'id'> & { id?: Id }

const REF_FIELD = { categories: 'categoryId', paymentMethods: 'paymentMethodId' } as const

const byDateDesc = (a: { date: string }, b: { date: string }) => b.date.localeCompare(a.date)

function upsert<T extends { id: Id }>(list: T[], item: WithOptionalId<T>): T {
  const full = { ...item, id: item.id ?? newId() } as T
  const index = list.findIndex((x) => x.id === full.id)
  if (index >= 0) list[index] = full
  else list.push(full)
  return full
}

function remove<T extends { id: Id }>(list: T[], id: Id): void {
  const index = list.findIndex((x) => x.id === id)
  if (index >= 0) list.splice(index, 1)
}

export const useFinanceStore = defineStore('finance', () => {
  const data = ref<FinanceData>(createEmptyData())
  const ready = ref(false)
  const saveError = ref(false)
  /**
   * I dati salvati su questo dispositivo ci sono ma non si leggono (errore nel codice, dati di una versione più nuova
   * dell'app, archivio rovinato). Allora l'app non salva e non sincronizza niente: ripartire vuota e salvare sopra
   * cancellerebbe i dati veri. `LoadErrorScreen` lo dice e permette di scaricarli così come sono.
   */
  const loadError = ref(false)
  const selectedYear = ref(new Date().getFullYear())
  /**
   * All'apertura si guarda il mese di oggi: la domanda più frequente è "come va questo mese". La scelta non viene
   * ricordata tra un'apertura e l'altra, così riaprendo il mese dopo non si trova il mese vecchio.
   */
  const selectedMonth = ref<number | 'all'>(new Date().getMonth())
  /** Oggi, per separare ciò che è già successo da ciò che è previsto. Si aggiorna quando l'app torna in primo piano. */
  const today = ref(todayIso())
  const activeVaultId = ref<string | null>(null)
  const dataStore: DataStore = deviceDataStore

  // --- persistenza -------------------------------------------------------

  let saveTimer: ReturnType<typeof setTimeout> | undefined

  async function flush() {
    clearTimeout(saveTimer)
    saveTimer = undefined
    if (loadError.value) return
    try {
      await dataStore.save(data.value, activeVaultId.value)
      saveError.value = false
    } catch (e) {
      console.error('Salvataggio non riuscito', e)
      saveError.value = true
    }
  }

  function scheduleSave() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(flush, 300)
  }

  /** `init()` si esegue una volta sola: chiamate ripetute (anche in contemporanea) aspettano la stessa. */
  let initPromise: Promise<void> | null = null
  let stopSaveWatch: WatchStopHandle | null = null

  // Salva subito se l'app va in background (es. l'utente chiude la scheda).
  function onVisibilityChange() {
    if (document.visibilityState === 'visible') today.value = todayIso()
    if (document.visibilityState === 'hidden' && saveTimer) void flush()
  }

  /**
   * Con `adoptDefaultData` (archivio personale di un account) i dati ancora nella chiave di default passano
   * all'archivio prima di caricarlo: senza, dopo una registrazione interrotta si partirebbe vuoti.
   */
  function init(locale: string, vaultId: string | null = null, options?: { adoptDefaultData?: boolean }): Promise<void> {
    const cleanVaultId = vaultId?.trim() || null
    if (initPromise && activeVaultId.value !== cleanVaultId) {
      initPromise = null
    }
    activeVaultId.value = cleanVaultId
    setActiveStorageVault(cleanVaultId)
    initPromise ??= load(locale, cleanVaultId, options?.adoptDefaultData === true)
    return initPromise
  }

  async function load(locale: string, vaultId: string | null, adoptDefaultData: boolean) {
    let loaded: FinanceData | null = null
    try {
      // Se la copia non riesce si finisce nel `catch`: creare dati vuoti la impedirebbe per sempre.
      if (adoptDefaultData && vaultId) await migrateDefaultDataToVault(vaultId)
      loaded = await dataStore.load(vaultId)
    } catch (e) {
      console.error('Caricamento non riuscito', e)
      // Niente dati di partenza e niente salvataggio: quelli salvati restano intatti.
      loadError.value = true
      ready.value = true
      return
    }
    data.value = loaded ?? createDefaultData(locale)
    if (!loaded) await flush()
    stopSaveWatch = watch(data, scheduleSave, { deep: true })
    document.addEventListener('visibilitychange', onVisibilityChange)
    ready.value = true
  }

  /**
   * Il contrario di `init()`: salva le modifiche in attesa, poi toglie salvataggio automatico e listener. Dopo,
   * `init()` ricarica da capo. Servirà al blocco dell'app (PKT-25) e nei test.
   */
  async function dispose() {
    if (saveTimer) await flush()
    stopSaveWatch?.()
    stopSaveWatch = null
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibilityChange)
    initPromise = null
    ready.value = false
  }

  /** Azzeramento completo dello store al blocco dell'app: salva prima le pendenze, poi svuota `data` in RAM. */
  async function resetForLock() {
    await dispose()
    activeVaultId.value = null
    setActiveStorageVault(null)
    data.value = createEmptyData()
    loadError.value = false
    saveError.value = false
  }

  function replaceAll(next: FinanceData) {
    data.value = next
    selectedYear.value = new Date().getFullYear()
    selectedMonth.value = new Date().getMonth()
  }

  /** Dati arrivati dalla sincronizzazione: a differenza di un ripristino, la pagina resta sull'anno e sul mese scelti. */
  async function applySynced(next: FinanceData) {
    data.value = next
    await flush()
  }

  // --- viste derivate ----------------------------------------------------

  const years = computed(() => availableYears(data.value, new Date().getFullYear()))
  const summary = computed(() => yearSummary(data.value, selectedYear.value, today.value))
  const forecastRows = computed(() => forecast(data.value, selectedYear.value, today.value))
  const estimatedMonthlyIncome = computed(() => estimateMonthlyIncome(data.value, today.value))
  /** Categorie effettivamente usate per la stima: quelle scelte o, se nessuna, quelle che si ripetono. */
  const estimateCategories = computed(() => estimateCategoryIds(data.value, today.value))
  /** Solo per l'anno corrente: negli altri anni non c'è un "mese di oggi". */
  const variableThisMonth = computed(() =>
    selectedYear.value === yearOf(today.value) ? variableSpending(data.value, today.value) : null,
  )
  /**
   * Le spese variabili del mese scelto confrontate con la media dei mesi precedenti dello stesso anno: per il mese di
   * oggi fino a oggi, per un mese passato a mese intero (come se "oggi" fosse il suo ultimo giorno). Un mese futuro non
   * ha ancora niente da confrontare.
   */
  const variableOfSelectedMonth = computed(() => {
    if (selectedMonth.value === 'all') return null
    const t = parseIsoDate(today.value)
    const key = selectedYear.value * 12 + selectedMonth.value
    const now = t.year * 12 + t.month
    if (key > now) return null
    return variableSpending(data.value, key === now ? today.value : lastDayOfMonth(selectedYear.value, selectedMonth.value))
  })

  const oneTimeOfYear = computed(() =>
    data.value.oneTimeExpenses.filter((e) => yearOf(e.date) === selectedYear.value).sort(byDateDesc),
  )
  const isMonthFiltered = computed(() => selectedMonth.value !== 'all')
  const monthSummaryData = computed(() => {
    if (selectedMonth.value === 'all') return null
    return monthSummary(data.value, selectedYear.value, selectedMonth.value, today.value)
  })
  const categoryTrends = computed(() => {
    const ms = monthSummaryData.value
    if (!ms || selectedMonth.value === 'all') return new Map<Id, TagTrendInfo>()
    const totals = ms.timing === 'current' ? ms.byCategoryToDate : ms.byCategory
    return tagTrends(data.value, selectedYear.value, selectedMonth.value, 'categoryId', totals, today.value)
  })
  const paymentMethodTrends = computed(() => {
    const ms = monthSummaryData.value
    if (!ms || selectedMonth.value === 'all') return new Map<Id, TagTrendInfo>()
    const totals = ms.timing === 'current' ? ms.byPaymentMethodToDate : ms.byPaymentMethod
    return tagTrends(data.value, selectedYear.value, selectedMonth.value, 'paymentMethodId', totals, today.value)
  })
  const oneTimeFiltered = computed(() => {
    if (selectedMonth.value === 'all') return oneTimeOfYear.value
    return oneTimeOfYear.value.filter((e) => parseIsoDate(e.date).month === selectedMonth.value)
  })
  const incomesOfYear = computed(() =>
    data.value.incomes.filter((e) => yearOf(e.date) === selectedYear.value).sort(byDateDesc),
  )
  const incomesFiltered = computed(() => {
    if (selectedMonth.value === 'all') return incomesOfYear.value
    return incomesOfYear.value.filter((e) => parseIsoDate(e.date).month === selectedMonth.value)
  })
  const recurringOfYear = computed(() =>
    data.value.recurringExpenses
      .filter((r) => isActiveInYear(r, selectedYear.value))
      .sort((a, b) => a.name.localeCompare(b.name)),
  )
  /**
   * Le spese ricorrenti dell'anno come le vede l'utente: una per spesa, anche se divisa in parti da un cambio
   * «da questo addebito in poi». Si mostra la parte in corso oggi (per un anno passato: al 31 dicembre; per un anno
   * futuro: al 1° gennaio).
   */
  const recurringSeriesOfYear = computed(() => {
    const year = selectedYear.value
    const thisYear = Number(today.value.slice(0, 4))
    const ref = year === thisYear ? today.value : year < thisYear ? `${year}-12-31` : `${year}-01-01`
    return groupRecurringSeries(data.value.recurringExpenses, ref)
      .filter((s) => s.parts.some((p) => isActiveInYear(p, year)))
      .sort((a, b) => a.current.name.localeCompare(b.current.name))
  })
  const simulationsOfYear = computed(() =>
    data.value.simulations.filter((s) => s.year === selectedYear.value).sort((a, b) => a.month - b.month),
  )
  const loans = computed(() => [...data.value.loans].sort(byDateDesc))
  const savedGoals = computed(() => withSavedAmounts(data.value.savingsGoals ?? [], data.value.savingsMovements ?? []))
  const savingsGoals = computed(() => sortSavingsGoals(savedGoals.value, today.value))
  const savingsSummaryData = computed(() => savingsSummary(savedGoals.value, today.value))
  const quickExpenses = computed(() => data.value.quickExpenses)

  const tagMaps = computed(() => ({
    categories: new Map(data.value.categories.map((t) => [t.id, t])),
    paymentMethods: new Map(data.value.paymentMethods.map((t) => [t.id, t])),
    tags: new Map(data.value.tags.map((t) => [t.id, t])),
  }))

  /**
   * Categorie, metodi e tag in ordine alfabetico nella lingua dell'app: menu, filtri e Impostazioni li leggono da
   * qui invece che da `data` (che li tiene nell'ordine di creazione, e così restano salvati e sincronizzati).
   */
  const sortedTags = computed(() => {
    const locale = i18n.global.locale.value
    const intl = LOCALES.find((l) => l.code === locale)?.intl ?? locale
    return {
      categories: sortTagsByName(data.value.categories, intl),
      paymentMethods: sortTagsByName(data.value.paymentMethods, intl),
      tags: sortTagsByName(data.value.tags, intl),
    }
  })

  function tag(kind: TagKind, id: Id): Tag | undefined {
    return tagMaps.value[kind].get(id)
  }

  // --- movimenti ---------------------------------------------------------

  /**
   * Categoria e metodo da cui parte una voce nuova: quelli dell'ultima voce aggiunta dello stesso tipo (le voci nuove
   * vanno in fondo all'elenco), se esistono ancora; altrimenti i primi dell'elenco. Chi registra spesso la stessa cosa
   * non deve cambiarli ogni volta, e non si salva "il primo della lista" senza volerlo.
   */
  function lastUsedTags(source: 'oneTime' | 'income' | 'recurring'): { categoryId: string; paymentMethodId: string } {
    const list = source === 'oneTime' ? data.value.oneTimeExpenses : source === 'income' ? data.value.incomes : data.value.recurringExpenses
    const last = list.at(-1)
    const pick = (kind: TagKind, id: string | undefined) =>
      (id && data.value[kind].some((t) => t.id === id) ? id : data.value[kind][0]?.id) ?? ''
    return { categoryId: pick('categories', last?.categoryId), paymentMethodId: pick('paymentMethods', last?.paymentMethodId) }
  }

  function saveOneTime(item: WithOptionalId<OneTimeExpense>): OneTimeExpense {
    const saved = upsert(data.value.oneTimeExpenses, { ...item, tagIds: item.tagIds ?? [] })
    selectedYear.value = yearOf(item.date)
    return saved
  }

  function saveQuickExpense(item: WithOptionalId<QuickExpense>): QuickExpense {
    const { amount, ...rest } = item
    const normalizedAmount = typeof amount === 'number' && Number.isInteger(amount) && amount > 0 ? amount : undefined
    return upsert(data.value.quickExpenses, {
      ...rest,
      name: item.name.trim(),
      notes: item.notes.trim(),
      tagIds: item.tagIds ?? [],
      ...(normalizedAmount !== undefined ? { amount: normalizedAmount } : {}),
    })
  }

  const deleteQuickExpense = (id: Id) => remove(data.value.quickExpenses, id)

  function moveQuickExpense(id: Id, direction: -1 | 1) {
    const list = data.value.quickExpenses
    const index = list.findIndex((q) => q.id === id)
    const target = index + direction
    if (index < 0 || target < 0 || target >= list.length) return
    const [item] = list.splice(index, 1)
    if (item) list.splice(target, 0, item)
  }

  /**
   * Registra subito una spesa variabile a partire da un inserimento rapido con importo fisso.
   * Restituisce null se il rapido non ha importo o se mancano categoria/metodo utilizzabili.
   */
  function triggerQuickExpense(preset: QuickExpense, date: IsoDate = today.value): OneTimeExpense | null {
    if (!preset.amount || preset.amount <= 0) return null
    const categoryId = tag('categories', preset.categoryId)?.id ?? data.value.categories[0]?.id
    const paymentMethodId = tag('paymentMethods', preset.paymentMethodId)?.id ?? data.value.paymentMethods[0]?.id
    if (!categoryId || !paymentMethodId) return null
    const tagIds = (preset.tagIds ?? []).filter((id) => !!tag('tags', id))
    return saveOneTime({
      name: preset.name,
      amount: preset.amount,
      date,
      categoryId,
      paymentMethodId,
      notes: preset.notes,
      tagIds,
    })
  }

  function saveIncome(item: WithOptionalId<Income>) {
    upsert(data.value.incomes, { ...item, tagIds: item.tagIds ?? [], notes: item.notes ?? '' })
    selectedYear.value = yearOf(item.date)
  }

  function saveRecurring(item: WithOptionalId<RecurringExpense>) {
    const notifications = normalizeNotifications(item.notifications)
    const { notifications: _raw, ...rest } = item
    upsert(data.value.recurringExpenses, {
      ...rest,
      ...(notifications.length ? { notifications } : {}),
    })
  }

  /**
   * Applica le regole indicate alle spese ricorrenti esistenti che non hanno ancora
   * promemoria configurati (`missing`) oppure a tutte (`all`). Restituisce quante voci sono cambiate.
   */
  function applyNotificationsToRecurring(rules: NotificationRule[], mode: 'missing' | 'all' = 'missing'): number {
    const normalized = normalizeNotifications(rules)
    let count = 0
    data.value.recurringExpenses = data.value.recurringExpenses.map((r) => {
      if (mode === 'missing' && r.notifications?.length) return r
      const { notifications: _old, ...rest } = r
      count++
      return {
        ...rest,
        ...(normalized.length ? { notifications: normalized.map((x) => ({ ...x })) } : {}),
      }
    })
    return count
  }

  const deleteOneTime = (id: Id) => remove(data.value.oneTimeExpenses, id)
  const deleteIncome = (id: Id) => remove(data.value.incomes, id)
  const deleteRecurring = (id: Id) => remove(data.value.recurringExpenses, id)
  /**
   * Cambia un solo addebito di una spesa ricorrente («Solo questo addebito»): lo salta, o gli dà un importo o un giorno
   * diverso. Un'eccezione che non cambia niente toglie quella che c'era (l'addebito torna quello della serie).
   */
  function saveRecurringException(item: RecurringExpense, exception: RecurringException) {
    const current = data.value.recurringExpenses.find((r) => r.id === item.id) ?? item
    upsert(data.value.recurringExpenses, withException(current, exception))
  }
  /** Ripristina un addebito cambiato da solo: torna quello della serie. */
  function restoreRecurringCharge(item: RecurringExpense, original: IsoDate) {
    saveRecurringException(item, { date: original })
  }
  /**
   * «Elimina» da un addebito, «Da questo addebito in poi»: la spesa finisce il giorno prima di `from`. Le parti che
   * partono da `from` in poi spariscono, quella in corso si ferma (con le sue eccezioni fino a lì).
   */
  function endRecurringSeriesFrom(item: RecurringExpense, from: IsoDate) {
    const key = seriesKey(item)
    const endDate = addDays(from, -1)
    const out: RecurringExpense[] = []
    for (const r of data.value.recurringExpenses) {
      if (seriesKey(r) !== key || (r.endDate && r.endDate <= endDate)) out.push(r)
      else if (r.startDate < from) {
        const exceptions = (r.exceptions ?? []).filter((e) => e.date <= endDate)
        const { exceptions: _old, ...rest } = r
        out.push({ ...rest, endDate, ...(exceptions.length ? { exceptions } : {}) })
      }
    }
    data.value.recurringExpenses = out
  }
  /** Elimina la spesa intera: tutte le parti collegate a `item` (o solo `item`, se non è mai stata divisa). */
  function deleteRecurringSeries(item: RecurringExpense) {
    const key = seriesKey(item)
    data.value.recurringExpenses = data.value.recurringExpenses.filter((r) => seriesKey(r) !== key)
  }

  // --- prestiti ----------------------------------------------------------

  function saveLoan(item: WithOptionalId<Omit<Loan, 'repayments'>>) {
    const existing = item.id ? data.value.loans.find((l) => l.id === item.id) : undefined
    upsert(data.value.loans, { ...item, repayments: existing?.repayments ?? [] })
  }

  const deleteLoan = (id: Id) => remove(data.value.loans, id)

  function addRepayment(loanId: Id, repayment: Omit<Repayment, 'id'>) {
    data.value.loans.find((l) => l.id === loanId)?.repayments.push({ ...repayment, id: newId() })
  }

  function deleteRepayment(loanId: Id, repaymentId: Id) {
    const loan = data.value.loans.find((l) => l.id === loanId)
    if (loan) remove(loan.repayments, repaymentId)
  }

  // --- simulazioni -------------------------------------------------------

  function addSimulation(sim: Omit<Simulation, 'id'>) {
    data.value.simulations.push({ ...sim, id: newId() })
  }

  const deleteSimulation = (id: Id) => remove(data.value.simulations, id)

  // --- salvadanai e obiettivi di risparmio ------------------------------

  /**
   * Salva il salvadanaio. `amountChange` è la differenza tra l'importo accantonato scritto nel modulo e quello
   * che c'era quando il modulo è stato aperto: diventa un movimento, così un versamento arrivato nel frattempo
   * da un altro dispositivo non si perde.
   */
  function saveSavingsGoal(item: WithOptionalId<SavingsGoal>, amountChange: Cents = 0): SavingsGoal {
    if (!data.value.savingsGoals) data.value.savingsGoals = []
    const goal = upsert(data.value.savingsGoals, { ...item, targetAmount: Math.max(0, item.targetAmount) })
    if (amountChange !== 0) addSavingsMovement(goal.id, amountChange)
    return goal
  }

  const deleteSavingsGoal = (id: Id) => {
    if (data.value.savingsGoals) remove(data.value.savingsGoals, id)
    if (data.value.savingsMovements) {
      data.value.savingsMovements = data.value.savingsMovements.filter((m) => m.goalId !== id)
    }
  }

  /**
   * Versamento (importo positivo) o prelievo (negativo) su un salvadanaio, rispetto all'importo che si vede
   * (`movementFor`). Restituisce l'id del movimento.
   */
  function addSavingsMovement(goalId: Id, amount: Cents): Id {
    if (!data.value.savingsMovements) data.value.savingsMovements = []
    const movement = { id: newId(), goalId, date: today.value, amount: movementFor(data.value.savingsMovements, goalId, amount) }
    data.value.savingsMovements.push(movement)
    return movement.id
  }

  /** Toglie un movimento (es. «Annulla» dopo un versamento rapido). */
  const removeSavingsMovement = (id: Id) => {
    if (data.value.savingsMovements) remove(data.value.savingsMovements, id)
  }

  // --- previsioni --------------------------------------------------------

  function setForecastSettings(patch: Partial<ForecastSettings>) {
    Object.assign(data.value.forecast, patch)
  }

  // --- budget ------------------------------------------------------------

  /** Importo nullo o non positivo = nessun limite per quella categoria. */
  function setBudgetLimit(categoryId: Id, amount: number | null) {
    if (amount !== null && amount > 0) data.value.budget.limits[categoryId] = amount
    else delete data.value.budget.limits[categoryId]
  }

  // --- categorie e metodi di pagamento -----------------------------------

  function allColors() {
    return [...data.value.categories, ...data.value.paymentMethods, ...data.value.tags].map((t) => t.color)
  }

  function nameTaken(kind: TagKind, name: string, exceptId?: Id) {
    const n = name.trim().toLocaleLowerCase()
    return data.value[kind].some((t) => t.id !== exceptId && t.name.toLocaleLowerCase() === n)
  }

  /** Restituisce false se il nome è vuoto o già usato. */
  function addTag(kind: TagKind, name: string): boolean {
    const trimmed = name.trim()
    if (!trimmed || nameTaken(kind, trimmed)) return false
    data.value[kind].push({ id: newId(), name: trimmed, color: pickUniqueColor(allColors()) })
    return true
  }

  function renameTag(kind: TagKind, id: Id, name: string): boolean {
    const trimmed = name.trim()
    const t = tag(kind, id)
    if (!t || !trimmed || nameTaken(kind, trimmed, id)) return false
    t.name = trimmed
    return true
  }

  function setTagColor(kind: TagKind, id: Id, color: string) {
    const t = tag(kind, id)
    if (t) t.color = color
  }

  function randomizeTagColor(kind: TagKind, id: Id) {
    setTagColor(kind, id, randomUniqueColor(allColors()))
  }

  /**
   * "Riarmonizza i colori": categorie, poi metodi, poi tag prendono colori della tavolozza in equilibrio, ognuno la
   * tinta più lontana da quelle già date (anche tra elenchi diversi, che compaiono uno accanto all'altro); "Altro" il
   * grigio. Sostituisce anche i colori scelti a mano: la pagina chiede conferma.
   */
  function harmonizeColors() {
    const given: string[] = []
    for (const kind of ['categories', 'paymentMethods', 'tags'] as const) {
      const list = data.value[kind]
      const colors = harmonizedColors(list.map((t) => t.name), given)
      list.forEach((t, i) => (t.color = colors[i]!))
      given.push(...colors)
    }
  }

  const tagUsageCounts = computed<Record<TagKind, Map<Id, number>>>(() => ({
    categories: countTagUsage(data.value, 'categories'),
    paymentMethods: countTagUsage(data.value, 'paymentMethods'),
    tags: countTagUsage(data.value, 'tags'),
  }))

  function tagUsage(kind: TagKind, id: Id): number {
    return tagUsageCounts.value[kind].get(id) ?? 0
  }

  /** Elimina una categoria/metodo/tag spostando le voci che lo usano su `reassignTo`. */
  function deleteTag(kind: TagKind, id: Id, reassignTo?: Id) {
    const d = data.value
    if (kind === 'tags') {
      for (const x of [...d.oneTimeExpenses, ...d.incomes, ...d.quickExpenses]) {
        if (x.tagIds?.includes(id)) {
          x.tagIds = x.tagIds.filter((t) => t !== id)
          if (reassignTo && !x.tagIds.includes(reassignTo)) {
            x.tagIds.push(reassignTo)
          }
        }
      }
      remove(d.tags, id)
      return
    }
    const field = REF_FIELD[kind]
    if (reassignTo) {
      for (const x of [...d.oneTimeExpenses, ...d.recurringExpenses, ...d.incomes, ...d.quickExpenses]) {
        if (x[field] === id) x[field] = reassignTo
      }
    }
    remove(d[kind], id)
    if (kind === 'categories') {
      d.forecast.incomeCategoryIds = d.forecast.incomeCategoryIds.filter((c) => c !== id)
      // Con la categoria spostata altrove il suo limite non ha più senso: i soldi ora contano in quella di destinazione.
      delete d.budget.limits[id]
    }
  }

  return {
    data,
    ready,
    activeVaultId,
    saveError,
    loadError,
    selectedYear,
    selectedMonth,
    isMonthFiltered,
    monthSummaryData,
    oneTimeFiltered,
    incomesFiltered,
    init,
    dispose,
    resetForLock,
    flush,
    replaceAll,
    applySynced,
    years,
    summary,
    forecastRows,
    estimatedMonthlyIncome,
    estimateCategories,
    categoryTrends,
    paymentMethodTrends,
    variableThisMonth,
    variableOfSelectedMonth,
    setForecastSettings,
    setBudgetLimit,
    today,
    oneTimeOfYear,
    incomesOfYear,
    recurringOfYear,
    recurringSeriesOfYear,
    simulationsOfYear,
    loans,
    savingsGoals,
    savingsSummaryData,
    quickExpenses,
    sortedTags,
    tag,
    lastUsedTags,
    saveOneTime,
    saveQuickExpense,
    deleteQuickExpense,
    moveQuickExpense,
    triggerQuickExpense,
    saveIncome,
    saveRecurring,
    applyNotificationsToRecurring,
    deleteOneTime,
    deleteIncome,
    deleteRecurring,
    deleteRecurringSeries,
    saveRecurringException,
    restoreRecurringCharge,
    endRecurringSeriesFrom,
    saveLoan,
    deleteLoan,
    addRepayment,
    deleteRepayment,
    addSimulation,
    deleteSimulation,
    saveSavingsGoal,
    deleteSavingsGoal,
    addSavingsMovement,
    removeSavingsMovement,
    addTag,
    renameTag,
    setTagColor,
    randomizeTagColor,
    harmonizeColors,
    tagUsageCounts,
    tagUsage,
    deleteTag,
  }
})
