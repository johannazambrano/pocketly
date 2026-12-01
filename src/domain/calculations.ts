/**
 * Calcoli finanziari di Pocketly (PKT-27, Fase 2): punto d'ingresso unico dei moduli in `calculations/`.
 * Fuori da `src/domain/calculations/` si importa sempre da qui (`@/domain/calculations`), mai dai sottomoduli.
 * L'elenco è esplicito: i pezzi interni (`incomeByMonth`, `sum`, `cutoffDate`…) restano fuori.
 *
 * - `summary.ts`: riepiloghi di anno e mese, spese variabili, prestiti, anni disponibili
 * - `forecast.ts`: stima delle entrate e previsione mese per mese
 * - `trends.ts`: confronti con la media (saldo del mese, andamento per categoria o metodo)
 * - `breakdown.ts`: ripartizioni per categoria, metodo e tag, voci di una riga
 * - `upcoming.ts`: prossimi addebiti
 * - `templates.ts`: voci frequenti per la compilazione rapida
 * - `shared.ts`: periodo attivo e funzioni di appoggio comuni
 */

export { periodStartMonth, type TagTotal } from './calculations/shared'
export {
  availableYears,
  loanStatus,
  monthSummary,
  variableSpending,
  yearSummary,
  type MonthSummary,
  type MonthTiming,
  type VariableSpending,
  type YearSummary,
} from './calculations/summary'
export {
  ESTIMATE_MONTHS,
  estimateCategoryIds,
  estimateMonthlyIncome,
  forecast,
  type ForecastRow,
} from './calculations/forecast'
export {
  averageBalanceBefore,
  balanceVsAverage,
  compareToAverage,
  monthBalanceAfterSavings,
  tagTrends,
  type TagTrendInfo,
  type Verdict,
} from './calculations/trends'
export {
  breakdownItems,
  monthBreakdown,
  tagBreakdown,
  type BreakdownItem,
  type HasTagsAndAmount,
  type MonthBreakdown,
  type TagSummaryItem,
} from './calculations/breakdown'
export { upcomingCharges, type UpcomingCharge } from './calculations/upcoming'
export {
  frequentTemplates,
  type FrequentTemplate,
  type FrequentTemplateItem,
} from './calculations/templates'
