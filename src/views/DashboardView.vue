<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useFinanceStore } from '@/stores/finance'
import { useAppearanceStore } from '@/stores/appearance'
import { useFormat } from '@/i18n'
import { upcomingCharges, type UpcomingCharge } from '@/domain/calculations'
import { lastDayOfMonth, parseIsoDate, yearOf } from '@/utils/dates'
import BalancePanel from '@/components/BalancePanel.vue'
import BreakdownList from '@/components/BreakdownList.vue'
import MonthSelector from '@/components/MonthSelector.vue'
import WelcomePanel from '@/components/WelcomePanel.vue'
import TransactionForm from '@/components/TransactionForm.vue'
import RecurringForm from '@/components/RecurringForm.vue'
import QuickExpenseBar from '@/components/QuickExpenseBar.vue'
import type { OneTimeExpense, RecurringExpense } from '@/types/models'
import { useMonthStep } from '@/composables/useMonthStep'
import { useDashboardPanel } from '@/composables/useDashboardPanel'

const finance = useFinanceStore()
const appearance = useAppearanceStore()
const router = useRouter()
const { t, money, month, date } = useFormat()

/**
 * Tornando indietro da un dettaglio, il focus riparte dalla riga da cui si era entrati, non dall'inizio della pagina:
 * con la tastiera o un lettore di schermo si continua da lì. La cronologia dice da quale pagina si torna (`forward`);
 * `preventScroll` lascia la pagina nel punto che il router ha già ripristinato.
 */
onMounted(() => {
  const from = router.options.history.state.forward
  if (typeof from !== 'string' || !from.startsWith('/dettaglio/')) return
  document.querySelector<HTMLElement>(`a[href="${CSS.escape(from)}"]`)?.focus({ preventScroll: true })
})

/** App ancora vuota: niente saldi a zero, solo il benvenuto con i primi passi. */
const isEmpty = computed(() => {
  const d = finance.data
  return !d.incomes.length && !d.oneTimeExpenses.length && !d.recurringExpenses.length && !d.loans.length
})
/** Tutta la pagina usa lo stesso "oggi" del negozio, che si aggiorna quando l'app torna in primo piano. */
const currentYear = computed(() => yearOf(finance.today))
const ms = computed(() => finance.monthSummaryData)

/** Il riquadro del saldo e le ripartizioni: conti in `domain/dashboard.ts`, parole in `useDashboardPanel`. */
const {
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
} = useDashboardPanel()

/**
 * Il titolo del periodo, sempre con l'anno ("Novembre 2026", "Tutto il 2026"): la barra in alto non mostra più l'anno
 * sulla dashboard, il periodo intero si legge qui.
 */
const periodTitle = computed(() => {
  const year = finance.selectedYear
  if (finance.selectedMonth === 'all') return t('dashboard.yearTitle', { year })
  return `${month(finance.selectedMonth)} ${year}`
})
const periodTitleClass = computed(() => {
  switch (appearance.platform) {
    case 'ios':
      return 'text-[34px] leading-tight font-bold tracking-tight text-ink'
    case 'android':
      return 'sr-only'
    default:
      return 'text-2xl font-bold tracking-tight text-ink'
  }
})

/**
 * Cambiare mese senza cercare le frecce: swipe orizzontale sul riquadro del saldo. I tasti ← → li gestisce il
 * MonthSelector, così valgono su ogni pagina che ha il filtro del mese.
 */
const { previous, next, go } = useMonthStep()

/** Uno swipe conta se è soprattutto orizzontale e lungo almeno 60px: lo scorrimento verticale della pagina resta libero. */
let touchStart: { x: number; y: number } | null = null
function onTouchStart(e: TouchEvent) {
  const t0 = e.touches[0]
  touchStart = e.touches.length === 1 && t0 ? { x: t0.clientX, y: t0.clientY } : null
}
function onTouchEnd(e: TouchEvent) {
  const t1 = e.changedTouches[0]
  if (!touchStart || !t1) return
  const dx = t1.clientX - touchStart.x
  const dy = t1.clientY - touchStart.y
  touchStart = null
  if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return
  // Il dito verso sinistra porta avanti nel tempo, come sfogliare un calendario.
  go(dx < 0 ? next.value : previous.value)
}

/** Chi usa un lettore di schermo sente quale periodo è ora mostrato, comunque lo si cambi. */
const announcement = ref('')
watch(
  () => [finance.selectedYear, finance.selectedMonth] as const,
  ([year, m]) => {
    announcement.value = m === 'all' ? t('dashboard.yearTitle', { year }) : `${month(m)} ${year}`
  },
)

/**
 * I prossimi addebiti arrivano alla fine del periodo guardato: a fine mese sul mese in corso, a fine dicembre
 * sull'anno. È la stessa finestra della nota sotto le uscite ("Più X in arrivo entro …"), così l'elenco somma
 * esattamente quella cifra e non serve un totale a parte. Sull'anno l'elenco è diviso per mese, con il totale di ogni
 * mese, e mostra i primi addebiti con «Mostra tutti».
 */
const upcomingUntil = computed(() =>
  lastDayOfMonth(finance.selectedYear, monthToDate.value ? (finance.selectedMonth as number) : 11),
)
const upcoming = computed(() => upcomingCharges(finance.data, finance.today, upcomingUntil.value))
/** Quanti addebiti si vedono sull'anno prima di «Mostra tutti»; se ne restano pochi in più si mostrano tutti. */
const UPCOMING_FIRST = 6
const upcomingExpanded = ref(false)
const upcomingCollapsible = computed(() => !monthToDate.value && upcoming.value.length > UPCOMING_FIRST + 2)
const upcomingShown = computed(() =>
  upcomingCollapsible.value && !upcomingExpanded.value ? upcoming.value.slice(0, UPCOMING_FIRST) : upcoming.value,
)
/** I gruppi per mese: sul mese in corso uno solo, senza intestazione. Il totale del mese conta anche le righe nascoste. */
const upcomingGroups = computed(() => {
  const groups: { month: number; label: string; total: number; charges: UpcomingCharge[] }[] = []
  for (const c of upcomingShown.value) {
    const m = parseIsoDate(c.date).month
    let g = groups.at(-1)
    if (!g || g.month !== m) {
      const total = upcoming.value.filter((u) => parseIsoDate(u.date).month === m).reduce((acc, u) => acc + u.amount, 0)
      g = { month: m, label: month(m), total, charges: [] }
      groups.push(g)
    }
    g.charges.push(c)
  }
  return groups
})
const upcomingTitle = computed(() =>
  monthToDate.value ? t('dashboard.upcomingMonth', monthArgs.value) : t('dashboard.upcoming'),
)
const upcomingEmpty = computed(() =>
  monthToDate.value ? t('dashboard.noUpcomingMonth', monthArgs.value) : t('dashboard.noUpcoming'),
)

/**
 * Ogni addebito si apre per la modifica, con lo stesso modulo delle pagine Variabili e Ricorrenti (per un ricorrente si
 * modifica la spesa intera). Chiuso il modulo, il focus torna sulla riga, o sul titolo dell'elenco se non c'è più.
 */
const editingOneTime = ref<OneTimeExpense | null>(null)
const editingRecurring = ref<RecurringExpense | null>(null)
const editingOccurrence = ref<string | null>(null)
const upcomingHeading = ref<HTMLElement | null>(null)
let returnKey: string | null = null
function editCharge(c: UpcomingCharge) {
  returnKey = c.key
  if (c.source === 'oneTime') editingOneTime.value = finance.data.oneTimeExpenses.find((e) => e.id === c.id) ?? null
  else {
    editingRecurring.value = finance.data.recurringExpenses.find((r) => r.id === c.id) ?? null
    editingOccurrence.value = c.original ?? c.date
  }
}
async function closeChargeForm() {
  editingOneTime.value = null
  editingRecurring.value = null
  await nextTick()
  const row = returnKey ? document.querySelector<HTMLElement>(`[data-charge-key="${CSS.escape(returnKey)}"]`) : null
  ;(row ?? upcomingHeading.value)?.focus()
  returnKey = null
}
const chargeLabel = (c: UpcomingCharge) =>
  t('dashboard.editCharge', { name: c.name, date: date(c.date), due: t('dashboard.dueIn', c.daysLeft), amount: money(c.amount) })

/** I prossimi addebiti riguardano il presente: si mostrano solo guardando l'anno in corso o il mese in corso. */
const showUpcoming = computed(
  () => finance.selectedYear === currentYear.value && (!ms.value || ms.value.timing === 'current'),
)
</script>

<template>
  <section class="space-y-4">
    <!--
      Il titolo della dashboard è il periodo che si sta guardando: grande su iPhone ("Novembre"), sul PC accanto al
      selettore ("Novembre 2026"); su Android il nome della pagina sta già nella barra in alto e il titolo resta per i
      lettori di schermo. Senza dati il titolo è semplicemente "Dashboard".
    -->
    <h2 v-if="isEmpty" class="sr-only">{{ t('dashboard.title') }}</h2>
    <WelcomePanel v-if="isEmpty" />

    <template v-else>
      <div
        class="flex gap-3"
        :class="appearance.platform === 'desktop' ? 'flex-wrap items-center justify-between' : 'flex-col'"
      >
        <h2 v-if="appearance.platform !== 'ios'" :class="periodTitleClass">{{ periodTitle }}</h2>
        <!-- Su iPhone il titolo grande è il menu del periodo: lo disegna il selettore. -->
        <MonthSelector :heading="appearance.platform === 'ios' ? periodTitle : undefined" />
      </div>

      <p class="sr-only" aria-live="polite">{{ announcement }}</p>

      <BalancePanel
        @touchstart.passive="onTouchStart"
        @touchend.passive="onTouchEnd"
        :main="mainPanel"
        :income="incomeFigure"
        :expenses="expensesFigure"
        :split="expensesSplit"
        :explain="explain"
      />

      <QuickExpenseBar manage-link />

      <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div v-if="showUpcoming" class="card space-y-3 md:col-span-2">
          <h3 ref="upcomingHeading" tabindex="-1" class="text-sm font-semibold text-ink-2 focus:outline-none">
            <i class="fa-solid fa-clock mr-1 text-recurring" aria-hidden="true"></i> {{ upcomingTitle }}
          </h3>
          <!--
            Su schermi larghi due colonne (colonne di testo: l'ordine per data scende lungo la prima e continua nella
            seconda), così l'importo resta vicino al suo nome. Sull'anno ogni mese ha la sua intestazione con il totale.
          -->
          <div v-if="upcoming.length" class="gap-x-8 md:columns-2">
            <div v-for="g in upcomingGroups" :key="g.month" class="mb-3 last:mb-0">
              <h4
                v-if="!monthToDate"
                class="flex break-after-avoid items-baseline justify-between gap-3 pb-1 text-xs font-semibold text-ink-4"
              >
                <span>{{ g.label }}</span><span>{{ money(g.total) }}</span>
              </h4>
              <ul>
                <li v-for="c in g.charges" :key="c.key" class="break-inside-avoid border-b border-line-soft last:border-b-0">
                  <button
                    type="button"
                    :data-charge-key="c.key"
                    :aria-label="chargeLabel(c)"
                    class="-mx-2 flex w-[calc(100%+1rem)] items-center justify-between gap-2 rounded-lg px-2 py-2 text-left transition-colors hover:bg-surface-2"
                    @click="editCharge(c)"
                  >
                    <!-- Android: l'iniziale in un cerchio, come le liste di Material. -->
                    <span
                      v-if="appearance.platform === 'android'"
                      class="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent-soft-2 text-sm font-medium text-accent-strongest"
                      aria-hidden="true"
                    >
                      {{ c.name.charAt(0).toLocaleUpperCase() }}
                    </span>
                    <span class="min-w-0 flex-1">
                      <span class="block truncate text-sm font-medium">{{ c.name }}</span>
                      <!-- Una scadenza vicina si segnala sul "quando", in ambra, non sull'importo: il rosso resta per il sotto zero. -->
                      <span class="block text-xs text-ink-4">
                        {{ date(c.date) }} ·
                        <span :class="{ 'font-medium text-caution': c.daysLeft <= 3 }">{{ t('dashboard.dueIn', c.daysLeft) }}</span>
                        <template v-if="c.source === 'oneTime'"> · {{ t('dashboard.upcomingVariable') }}</template>
                      </span>
                    </span>
                    <span class="flex shrink-0 items-center gap-2 text-sm font-semibold text-ink-2">
                      {{ money(c.amount) }}
                      <!-- iPhone: la freccia di una riga che si apre; altrove la matita della modifica. -->
                      <i
                        class="fa-solid text-xs text-ink-5"
                        :class="appearance.platform === 'ios' ? 'fa-chevron-right' : 'fa-pen'"
                        aria-hidden="true"
                      ></i>
                    </span>
                  </button>
                </li>
              </ul>
            </div>
          </div>
          <p v-if="!upcoming.length" class="text-xs text-ink-4">{{ upcomingEmpty }}</p>
          <button
            v-else-if="upcomingCollapsible"
            type="button"
            class="-ml-1 inline-flex min-h-10 items-center gap-1.5 rounded-lg px-1 text-sm font-medium text-accent hover:text-accent-strong"
            :aria-expanded="upcomingExpanded"
            @click="upcomingExpanded = !upcomingExpanded"
          >
            {{ upcomingExpanded ? t('dashboard.upcomingFewer') : t('dashboard.upcomingAll', { n: upcoming.length }) }}
          </button>
        </div>

        <div class="card space-y-3">
          <h3 class="text-sm font-semibold text-ink-2">{{ t('dashboard.byCategory') }}</h3>
          <BreakdownList kind="categories" linked :totals="categoryTotals" :trends="finance.categoryTrends" :grand-total="breakdownGrandTotal" :empty-text="categoryEmptyText" />
        </div>

        <div class="card space-y-3">
          <h3 class="text-sm font-semibold text-ink-2">{{ t('dashboard.byPayment') }}</h3>
          <BreakdownList kind="paymentMethods" linked :totals="paymentTotals" :trends="finance.paymentMethodTrends" :grand-total="breakdownGrandTotal" :empty-text="categoryEmptyText" />
        </div>
      </div>
    </template>
    <TransactionForm :open="!!editingOneTime" kind="expense" :item="editingOneTime" @close="closeChargeForm" />
    <RecurringForm :open="!!editingRecurring" :item="editingRecurring" :occurrence="editingOccurrence" @close="closeChargeForm" />
  </section>
</template>
