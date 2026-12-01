import { computed } from 'vue'
import { useFinanceStore } from '@/stores/finance'
import { useFormat } from '@/i18n'
import { balanceVsAverage, compareToAverage, ESTIMATE_MONTHS } from '@/domain/calculations'
import { mainFigureKind, paceSoFar, periodFigures, periodRange } from '@/domain/dashboard'
import { savedBetween } from '@/domain/savings'
import { yearOf } from '@/utils/dates'

const VERDICT_KEY = { above: 'Above', inline: 'Inline', below: 'Below' } as const

/**
 * Il riquadro del saldo della Dashboard (`BalancePanel`) e le ripartizioni, per il periodo scelto nello store.
 * I conti stanno in `domain/dashboard.ts`; qui si scelgono le parole. Il riquadro ha una sola cifra grande, la
 * risposta a "dove arriverò" (vedi `mainFigureKind`); sotto, entrate e uscite fino a oggi, ciascuna con quanto deve
 * ancora arrivare: sono loro a spiegare la distanza tra oggi e la fine del periodo, e ogni cifra compare una volta sola.
 */
export function useDashboardPanel() {
  const finance = useFinanceStore()
  const { t, money, month, locale } = useFormat()

  const s = computed(() => finance.summary)
  const ms = computed(() => finance.monthSummaryData)
  const monthToDate = computed(() => ms.value?.timing === 'current')
  const isFutureMonth = computed(() => ms.value?.timing === 'future')
  const isPastYear = computed(() => finance.selectedYear < yearOf(finance.today))

  const selectedMonthName = computed(() => {
    if (finance.selectedMonth === 'all') return ''
    const name = month(finance.selectedMonth)
    return locale.value === 'it' ? name.toLocaleLowerCase('it') : name
  })
  const monthArgs = computed(() => ({ month: selectedMonthName.value }))
  /** Fino a quando arriva il previsto, nelle note di entrate e uscite: "fine mese" per un mese, "dicembre" per l'anno. */
  const until = computed(() => t(ms.value ? 'dashboard.untilMonthEnd' : 'dashboard.untilDecember'))

  /** Quanto è andato nei salvadanai nel periodo scelto, contando solo i movimenti già fatti (`PKT-19`). */
  const savedInPeriod = computed(() => {
    const { from, to } = periodRange(finance.selectedYear, finance.selectedMonth)
    return savedBetween(finance.data.savingsMovements ?? [], from, to, finance.today)
  })

  const figures = computed(() => periodFigures(s.value, ms.value, isPastYear.value, savedInPeriod.value))
  const kind = computed(() => mainFigureKind(ms.value, figures.value))

  const incomeLabel = computed(() => {
    if (ms.value) return t(monthToDate.value ? 'dashboard.incomeToDate' : 'dashboard.incomeMonth', monthArgs.value)
    return t(isPastYear.value ? 'dashboard.income' : 'dashboard.incomeToDate')
  })
  /**
   * La stima si dice una volta sola, nella riga sotto la cifra grande. Qui, tra i fatti delle entrate, compare solo ciò
   * che è già registrato con una data futura; se in arrivo c'è solo la stima, la nota non c'è.
   */
  const incomeHint = computed(() => {
    const { toCome, estimated } = figures.value.incomeAhead
    const recorded = toCome - estimated
    if (recorded <= 0) return undefined
    return t('dashboard.incomeToCome', { amount: money(recorded), until: until.value })
  })

  const expensesLabel = computed(() => {
    if (ms.value) {
      if (isFutureMonth.value) return t('dashboard.expensesScheduled')
      return t(monthToDate.value ? 'dashboard.expensesToDate' : 'dashboard.expensesMonth', monthArgs.value)
    }
    return t(isPastYear.value ? 'dashboard.expenses' : 'dashboard.expensesToDate')
  })
  /** Sotto le uscite "a oggi", quanto è ancora in arrivo: insieme alla nota delle entrate spiega il previsto. */
  const expensesHint = computed(() => {
    if (ms.value?.timing === 'future') return t('dashboard.scheduledHint', monthArgs.value)
    if (ms.value ? ms.value.timing === 'past' : isPastYear.value) return undefined
    const toCome = figures.value.expensesAhead
    return toCome > 0 ? t('dashboard.stillToCome', { amount: money(toCome), until: until.value }) : t('dashboard.expensesHint')
  })

  /**
   * La riga dei salvadanai sotto la cifra grande, che porta a Budget → Salvadanai. Spiega perché la cifra non è entrate
   * meno uscite (quanto è andato nei salvadanai nel periodo) e, per il mese in corso, quanto l'app consiglia di metterci
   * («in linea» quando la quota è raggiunta). Senza movimenti nel periodo e senza quota da consigliare non c'è.
   */
  const savingsLine = computed(() => {
    const saved = savedInPeriod.value
    const quota = finance.savingsSummaryData.totalMonthlyQuota
    const timing = ms.value?.timing
    const scope = ms.value ? t('dashboard.savingsInMonth', monthArgs.value) : t('dashboard.savingsInYear', { year: finance.selectedYear })
    const moved =
      saved > 0
        ? t('dashboard.savingsPut', { amount: money(saved) })
        : saved < 0
          ? t('dashboard.savingsTaken', { amount: money(-saved) })
          : ''
    if (timing === 'current' && quota > 0) {
      if (saved >= quota) return t('dashboard.savingsInline', { amount: money(saved), quota: money(quota) })
      if (saved > 0) return t('dashboard.savingsBelowQuota', { amount: money(saved), quota: money(quota) })
      if (saved < 0) return t('dashboard.savingsTakenQuota', { amount: money(-saved), quota: money(quota) })
      return t('dashboard.savingsQuota', { quota: money(quota) })
    }
    if (timing === 'future') return quota > 0 ? t('dashboard.savingsQuotaFuture', { quota: money(quota) }) : undefined
    return moved ? `${moved} ${scope}` : undefined
  })

  /**
   * Un mese chiuso dice com'è andato: la cifra grande (al netto dei salvadanai) rispetto alla media dei mesi precedenti
   * dell'anno, contata allo stesso modo (`balanceVsAverage`). Per un saldo "sopra" vuol dire meglio.
   */
  const pastMonthVerdict = computed(() => {
    if (ms.value?.timing !== 'past') return undefined
    const result = balanceVsAverage(finance.data, finance.selectedYear, finance.selectedMonth as number, finance.today)
    if (!result) return undefined
    return t(`dashboard.balanceVs${VERDICT_KEY[result.verdict]}`, { average: money(result.average) })
  })

  /**
   * Quando il previsto conta su entrate stimate lo dice subito sotto la cifra, sempre visibile: chi guarda solo il numero
   * grande deve sapere che una parte non è ancora successa. "Contando", non "di cui": la stima può superare il previsto.
   */
  const estimateLine = computed(() => {
    const { estimated } = figures.value.incomeAhead
    return estimated > 0 ? t('dashboard.countingEstimate', { amount: money(estimated) }) : undefined
  })

  /**
   * Quando la cifra è positiva solo grazie alla stima, sotto si legge il conto senza: il previsto meno le entrate stimate,
   * sotto zero per definizione. Prende il posto della frase sulla stima (la stima si dice comunque una volta sola).
   */
  const withoutEstimate = computed(() => {
    const f = figures.value
    return f.estimateDecisive && f.projected !== null
      ? { label: t('dashboard.withoutEstimate'), value: f.projected - f.incomeAhead.estimated }
      : undefined
  })

  const mainFigure = computed(() => {
    const f = figures.value
    if (kind.value === 'future') {
      return {
        label: t('dashboard.projectedMonth', monthArgs.value),
        value: f.projected as number,
        estimate: estimateLine.value,
        neutral: f.estimateDecisive,
        withoutEstimate: withoutEstimate.value,
        // Senza stima la cifra è fatta solo di ciò che è registrato, e lo si dice.
        note: estimateLine.value ? undefined : t('dashboard.futureNoteRecorded'),
      }
    }
    if (kind.value === 'projected') {
      return {
        label: ms.value ? t('dashboard.projectedMonth', monthArgs.value) : t('dashboard.projected', { year: finance.selectedYear }),
        value: f.projected as number,
        neutral: f.estimateDecisive,
        withoutEstimate: withoutEstimate.value,
        // La portata detta sempre: nel mese è il risultato del mese, nell'anno quello dall'inizio dell'anno. Non è il saldo
        // del conto, che l'app non conosce. Se il previsto conta su entrate stimate, la stessa frase dice quanto ne manca:
        // è il motivo per cui oggi si può essere sotto e a fine periodo sopra.
        today: {
          label: ms.value ? t('dashboard.sinceMonthStart', monthArgs.value) : t('dashboard.sinceYearStart'),
          value: f.balance,
          after:
            f.incomeAhead.estimated > 0 && !withoutEstimate.value
              ? t('dashboard.estimateStillToCome', { amount: money(f.incomeAhead.estimated) })
              : undefined,
        },
      }
    }
    if (kind.value === 'month') {
      return {
        label: t(monthToDate.value ? 'dashboard.balanceMonthToDate' : 'dashboard.balanceMonth', monthArgs.value),
        value: f.balance,
        hint: monthToDate.value ? t('dashboard.balanceHint') : pastMonthVerdict.value,
      }
    }
    return {
      label: t(isPastYear.value ? 'dashboard.balanceYear' : 'dashboard.balanceToDate'),
      value: f.balance,
      hint: isPastYear.value ? undefined : t('dashboard.balanceHint'),
    }
  })

  /** La cifra grande con, sotto, la riga dei salvadanai. */
  const mainPanel = computed(() => ({ ...mainFigure.value, savings: savingsLine.value }))

  /**
   * "Come si arriva a questa cifra": il conto dietro il previsto, solo quando la cifra grande è un previsto.
   * Le righe sommano sempre al previsto: risultato fino a oggi (o, per un mese futuro, niente), più le entrate che devono
   * ancora arrivare (registrate e stimate separate), meno le uscite in arrivo.
   */
  const explain = computed(() => {
    if (kind.value !== 'future' && kind.value !== 'projected') return null
    const f = figures.value
    const main = mainFigure.value
    const { toCome, estimated } = f.incomeAhead
    const recordedAhead = toCome - estimated
    const rows: { key: string; label: string; note?: string; value: number }[] = []
    if (!isFutureMonth.value) {
      rows.push({
        key: 'today',
        label: ms.value ? t('dashboard.sinceMonthStart', monthArgs.value).replace(/:$/, '') : t('dashboard.sinceYearStart').replace(/:$/, ''),
        value: f.balance,
      })
    }
    if (recordedAhead > 0) rows.push({ key: 'recorded', label: t('dashboard.explainRecorded'), note: t('dashboard.explainRecordedNote'), value: recordedAhead })
    if (estimated > 0) rows.push({ key: 'estimated', label: t('dashboard.explainEstimated'), note: t('dashboard.explainEstimatedNote'), value: estimated })
    if (f.expensesAhead > 0) {
      rows.push({
        key: 'expenses',
        label: t(isFutureMonth.value ? 'dashboard.expensesScheduled' : 'dashboard.explainExpenses'),
        value: -f.expensesAhead,
      })
    }
    let estimate: string | undefined
    if (estimated > 0 && finance.estimatedMonthlyIncome > 0) {
      const names = finance.estimateCategories.map((id) => finance.tag('categories', id)?.name).filter(Boolean)
      estimate = t('dashboard.explainEstimate', {
        amount: money(finance.estimatedMonthlyIncome),
        n: ESTIMATE_MONTHS,
        categories: names.join(', '),
      })
    }
    return { rows, total: { label: main.label, value: main.value, neutral: f.estimateDecisive }, estimate }
  })

  const incomeFigure = computed(() => ({ label: incomeLabel.value, value: figures.value.income, hint: incomeHint.value }))
  const expensesFigure = computed(() => ({ label: expensesLabel.value, value: figures.value.expenses, hint: expensesHint.value }))

  /**
   * Le uscite mostrate nel riquadro, divise tra ricorrenti e variabili: le due parti sommano sempre il totale.
   * Se una parte è zero la divisione ripeterebbe il totale, quindi non si mostra.
   * Sotto ogni parte una frase sempre visibile dice com'è rispetto alla media, con la media tra parentesi: il confronto
   * è già fatto, non resta da calcolare a mente. Nel mese in corso le variabili si confrontano con il "ritmo" medio
   * (`paceSoFar`).
   */
  const expensesSplit = computed(() => {
    const m = ms.value
    const { recurring, variable } = figures.value
    if (recurring <= 0 || variable <= 0) return null

    const monthlyRecurring = Math.round(s.value.monthlyRecurring)
    let recurringNote: string | undefined
    let variableNote: string | undefined
    if (!m) {
      // Sull'anno ricorrenti e variabili dicono la loro media mensile: il confronto con il ritmo del mese sta nella
      // vista del mese, qui parlerebbe di un periodo diverso da quello guardato.
      recurringNote = t('dashboard.splitRecurringAverage', { amount: money(monthlyRecurring) })
      const v = finance.variableThisMonth
      if (v && v.previousAverage !== null) {
        variableNote = t('dashboard.splitRecurringAverage', { amount: money(v.previousAverage) })
      }
    } else if (m.timing !== 'future') {
      // Le ricorrenti del mese a confronto con la loro media mensile (solo a mese finito: a metà mese sarebbero parziali).
      if (!monthToDate.value) {
        const verdict = compareToAverage(recurring, monthlyRecurring)
        recurringNote = t(`dashboard.splitRecurring${VERDICT_KEY[verdict]}`, { average: money(monthlyRecurring) })
      } else {
        recurringNote = t('dashboard.splitRecurringAverage', { amount: money(monthlyRecurring) })
      }
      const vm = finance.variableOfSelectedMonth
      if (vm && vm.previousAverage !== null) {
        variableNote = monthToDate.value
          ? t(`dashboard.splitPace${VERDICT_KEY[compareToAverage(vm.toDate, paceSoFar(vm.previousAverage, finance.today))]}`, {
              average: money(vm.previousAverage),
            })
          : t(`dashboard.splitVariable${VERDICT_KEY[compareToAverage(vm.total, vm.previousAverage)]}`, {
              average: money(vm.previousAverage),
            })
      }
    }

    return [
      { key: 'recurring', label: t('dashboard.splitRecurring'), value: recurring, dot: 'bg-recurring-dot', note: recurringNote },
      { key: 'variable', label: t('dashboard.splitVariable'), value: variable, dot: 'bg-variable', note: variableNote },
    ]
  })

  const categoryTotals = computed(() => figures.value.byCategory)
  const paymentTotals = computed(() => figures.value.byPaymentMethod)
  const breakdownGrandTotal = computed(() => figures.value.expenses || 1)
  const categoryEmptyText = computed(() => (ms.value ? t('dashboard.emptyMonth', monthArgs.value) : t('dashboard.empty')))

  return {
    monthToDate,
    monthArgs,
    mainPanel,
    incomeFigure,
    expensesFigure,
    expensesSplit,
    explain,
    categoryTotals,
    paymentTotals,
    breakdownGrandTotal,
    categoryEmptyText,
  }
}
