<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { useFinanceStore } from '@/stores/finance'
import { useAppearanceStore } from '@/stores/appearance'
import { useFormat } from '@/i18n'
import { upcomingCharges, type UpcomingCharge } from '@/domain/calculations'
import { groupUpcomingByMonth } from '@/domain/dashboard'
import { lastDayOfMonth } from '@/utils/dates'
import TransactionForm from '@/components/TransactionForm.vue'
import RecurringForm from '@/components/RecurringForm.vue'
import type { OneTimeExpense, RecurringExpense } from '@/types/models'

/**
 * La card «Prossimi addebiti» della Dashboard, con i moduli per modificarli. La vista la mostra solo guardando l'anno
 * in corso o il mese in corso.
 */
const props = defineProps<{
  /** Si guarda il mese in corso (altrimenti l'anno in corso). */
  monthToDate: boolean
  /** Il nome del mese per i testi (`{ month }`), come in `useDashboardPanel`. */
  monthArgs: { month: string }
}>()

const finance = useFinanceStore()
const appearance = useAppearanceStore()
const { t, money, month, date } = useFormat()

/**
 * I prossimi addebiti arrivano alla fine del periodo guardato: a fine mese sul mese in corso, a fine dicembre
 * sull'anno. È la stessa finestra della nota sotto le uscite ("Più X in arrivo entro …"), così l'elenco somma
 * esattamente quella cifra e non serve un totale a parte. Sull'anno l'elenco è diviso per mese, con il totale di ogni
 * mese, e mostra i primi addebiti con «Mostra tutti».
 */
const upcomingUntil = computed(() =>
  lastDayOfMonth(finance.selectedYear, props.monthToDate ? (finance.selectedMonth as number) : 11),
)
const upcoming = computed(() => upcomingCharges(finance.data, finance.today, upcomingUntil.value))
/** Quanti addebiti si vedono sull'anno prima di «Mostra tutti»; se ne restano pochi in più si mostrano tutti. */
const UPCOMING_FIRST = 6
const upcomingExpanded = ref(false)
const upcomingCollapsible = computed(() => !props.monthToDate && upcoming.value.length > UPCOMING_FIRST + 2)
const upcomingShown = computed(() =>
  upcomingCollapsible.value && !upcomingExpanded.value ? upcoming.value.slice(0, UPCOMING_FIRST) : upcoming.value,
)
/** I gruppi per mese: sul mese in corso uno solo, senza intestazione. Il totale del mese conta anche le righe nascoste. */
const upcomingGroups = computed(() =>
  groupUpcomingByMonth(upcomingShown.value, upcoming.value).map((g) => ({ ...g, label: month(g.month) })),
)
const upcomingTitle = computed(() =>
  props.monthToDate ? t('dashboard.upcomingMonth', props.monthArgs) : t('dashboard.upcoming'),
)
const upcomingEmpty = computed(() =>
  props.monthToDate ? t('dashboard.noUpcomingMonth', props.monthArgs) : t('dashboard.noUpcoming'),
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
</script>

<template>
  <div class="card space-y-3 md:col-span-2">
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
  <TransactionForm :open="!!editingOneTime" kind="expense" :item="editingOneTime" @close="closeChargeForm" />
  <RecurringForm :open="!!editingRecurring" :item="editingRecurring" :occurrence="editingOccurrence" @close="closeChargeForm" />
</template>
