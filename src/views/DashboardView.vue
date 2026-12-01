<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useFinanceStore } from '@/stores/finance'
import { useAppearanceStore } from '@/stores/appearance'
import { useFormat } from '@/i18n'
import { yearOf } from '@/utils/dates'
import BalancePanel from '@/components/BalancePanel.vue'
import BreakdownList from '@/components/BreakdownList.vue'
import MonthSelector from '@/components/MonthSelector.vue'
import WelcomePanel from '@/components/WelcomePanel.vue'
import QuickExpenseBar from '@/components/QuickExpenseBar.vue'
import DashboardUpcomingCard from '@/components/dashboard/DashboardUpcomingCard.vue'
import { useMonthStep } from '@/composables/useMonthStep'
import { useDashboardPanel } from '@/composables/useDashboardPanel'

const finance = useFinanceStore()
const appearance = useAppearanceStore()
const router = useRouter()
const { t, month } = useFormat()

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
        <DashboardUpcomingCard v-if="showUpcoming" :month-to-date="monthToDate" :month-args="monthArgs" />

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
  </section>
</template>
