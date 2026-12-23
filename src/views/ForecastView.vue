<script setup lang="ts">
import { computed, reactive, watch } from 'vue'
import { useFinanceStore } from '@/stores/finance'
import { useFormat } from '@/i18n'
import { ESTIMATE_MONTHS } from '@/domain/calculations'
import { vAmountOnly } from '@/utils/amountField'
import { toCents } from '@/utils/money'
import PageHeader from '@/components/PageHeader.vue'

const finance = useFinanceStore()
const { t, money, month } = useFormat()

/** Nell'anno corrente si possono simulare solo i mesi da oggi in poi. */
const firstSimMonth = computed(() => {
  const now = new Date()
  return finance.selectedYear === now.getFullYear() ? now.getMonth() : 0
})
const simMonths = computed(() => Array.from({ length: 12 - firstSimMonth.value }, (_, i) => firstSimMonth.value + i))

const sim = reactive({ name: '', amount: '', month: 0 })
watch(firstSimMonth, (m) => (sim.month = m), { immediate: true })

// --- stima facoltativa delle entrate future -------------------------------

const settings = computed(() => finance.data.forecast)
/** Le categorie mostrate come scelte sono quelle davvero usate, anche quando le sceglie l'app in automatico. */
const chosenCategories = computed(() => new Set(finance.estimateCategories))
const automatic = computed(() => !settings.value.incomeCategoryIds.length)

function toggleEstimate(on: boolean) {
  // Da qui in poi vale la scelta dell'utente, anche quando spegne la stima accesa di serie.
  finance.setForecastSettings({ estimateIncome: on, estimateChosen: true })
}

function toggleCategory(id: string) {
  // Toccare una categoria fissa la scelta: si parte da quelle in uso, anche se erano automatiche.
  const ids = finance.estimateCategories
  finance.setForecastSettings({ incomeCategoryIds: ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id] })
}

function addSimulation() {
  const amount = toCents(sim.amount)
  if (!sim.name.trim() || amount === null || amount <= 0) return
  finance.addSimulation({ name: sim.name.trim(), amount, year: finance.selectedYear, month: sim.month })
  sim.name = ''
  sim.amount = ''
}
</script>

<template>
  <section class="space-y-4">
    <PageHeader :title="t('forecast.title')" />

    <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]">
      <div class="space-y-4">
        <div class="card space-y-3">
          <h3 class="text-sm font-semibold text-ink-2">
            <i class="fa-solid fa-wand-magic-sparkles mr-1 text-recurring"></i> {{ t('forecast.simulateTitle') }}
          </h3>
          <p class="text-xs text-ink-4">{{ t('forecast.simulateHint') }}</p>
          <form class="space-y-2" @submit.prevent="addSimulation">
            <input v-model="sim.name" required maxlength="80" :placeholder="t('forecast.simNamePlaceholder')" class="field" />
            <div class="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
              <input v-amount-only v-model="sim.amount" required inputmode="decimal" placeholder="0,00" class="field" />
              <select v-model.number="sim.month" class="field" :aria-label="t('common.month')">
                <option v-for="m in simMonths" :key="m" :value="m">{{ month(m) }}</option>
              </select>
              <button type="submit" class="col-span-2 min-h-10 rounded-lg bg-recurring-fill px-4 text-sm font-medium text-on-color sm:col-span-1">{{ t('forecast.simulate') }}</button>
            </div>
          </form>
          <div class="space-y-1 pt-1">
            <div
              v-for="s in finance.simulationsOfYear"
              :key="s.id"
              class="flex items-center justify-between gap-2 rounded bg-recurring-soft py-1 pr-1 pl-2.5 text-xs"
            >
              <span class="min-w-0">
                <strong>{{ s.name }}</strong> ({{ month(s.month) }}):
                <span class="font-semibold text-recurring-strong">{{ money(s.amount) }}</span>
              </span>
              <button type="button" class="icon-btn shrink-0 text-negative-light" :aria-label="t('common.delete')" @click="finance.deleteSimulation(s.id)">
                <i class="fa-solid fa-xmark"></i>
              </button>
            </div>
            <p v-if="!finance.simulationsOfYear.length" class="text-xs text-ink-4 italic">{{ t('forecast.noSimulations') }}</p>
          </div>
        </div>

        <div class="card space-y-3">
          <h3 class="text-sm font-semibold text-ink-2">
            <i class="fa-solid fa-sack-dollar mr-1 text-accent"></i> {{ t('forecast.estimateTitle') }}
          </h3>
          <p class="text-xs text-ink-4">{{ t('forecast.estimateHint') }}</p>
          <label class="flex min-h-10 cursor-pointer items-center gap-2 text-sm font-medium text-ink-2">
            <input
              type="checkbox"
              class="h-4 w-4 accent-accent-icon"
              :checked="settings.estimateIncome"
              @change="toggleEstimate(($event.target as HTMLInputElement).checked)"
            />
            {{ t('forecast.estimateToggle') }}
          </label>
          <div v-if="settings.estimateIncome" class="space-y-2">
            <p class="field-label">{{ t('forecast.estimateCategories') }}</p>
            <div class="flex flex-wrap gap-2">
              <label
                v-for="c in finance.sortedTags.categories"
                :key="c.id"
                class="inline-flex min-h-10 cursor-pointer items-center gap-2 rounded-full border px-3 text-xs font-medium focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent-icon"
                :class="chosenCategories.has(c.id) ? 'border-accent-icon bg-accent-soft text-accent' : 'border-line-strong text-ink-3'"
              >
                <input type="checkbox" class="sr-only" :checked="chosenCategories.has(c.id)" @change="toggleCategory(c.id)" />
                <span class="h-2.5 w-2.5 rounded-full" :style="{ backgroundColor: c.color }"></span>{{ c.name }}
              </label>
            </div>
            <p v-if="!chosenCategories.size" class="text-xs text-caution">{{ t('forecast.estimateNeedCategory') }}</p>
            <p v-else-if="automatic" class="text-xs text-ink-4">{{ t('forecast.estimateAutomatic') }}</p>
            <p v-else-if="finance.estimatedMonthlyIncome > 0" class="text-xs text-accent">
              {{ t('forecast.estimateBasis', { amount: money(finance.estimatedMonthlyIncome), n: ESTIMATE_MONTHS }) }}
            </p>
            <p v-else class="text-xs text-caution">{{ t('forecast.estimateNoData') }}</p>
          </div>
        </div>
      </div>

      <div class="card space-y-3">
        <h3 class="text-sm font-semibold text-ink-2">
          <i class="fa-solid fa-chart-line mr-1 text-accent"></i> {{ t('forecast.projectionTitle') }}
        </h3>
        <p class="text-xs text-ink-4">{{ t('forecast.projectionHint') }}</p>
        <div class="-mx-4 overflow-x-auto px-4">
          <table class="w-full border-collapse text-left text-xs">
            <thead class="bg-surface-3 text-ink-3">
              <tr>
                <th class="p-2">{{ t('common.month') }}</th>
                <th class="p-2 text-right">{{ t('forecast.income') }}</th>
                <th class="p-2 text-right">{{ t('forecast.expenses') }}</th>
                <th class="p-2 text-right">{{ t('forecast.balance') }}</th>
                <th class="p-2 text-right">{{ t('forecast.cumulative') }}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line-soft whitespace-nowrap">
              <tr v-for="row in finance.forecastRows" :key="row.month">
                <td class="p-2 font-medium">{{ month(row.month, 'short') }}</td>
                <td class="p-2 text-right text-accent" :class="{ italic: row.incomeEstimated }">{{ money(row.income) }}</td>
                <td class="p-2 text-right text-negative">{{ money(row.expenses) }}</td>
                <td class="p-2 text-right font-bold" :class="row.balance >= 0 ? 'text-positive' : 'text-negative'">{{ money(row.balance) }}</td>
                <td class="p-2 text-right" :class="row.cumulative >= 0 ? 'text-ink-2' : 'text-negative'">{{ money(row.cumulative) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </section>
</template>
