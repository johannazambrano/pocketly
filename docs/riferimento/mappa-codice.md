---
source-files: []
verified: 2026-12-01
---

# Mappa del Codice

Questa mappa censisce l'intero repository Pocketly (`src/`, `server/`, `scripts/`, `deploy/`). Per ciascun file sono indicati:
- **Percorso:** path relativo alla radice del repository.
- **Responsabilità:** scopo primario del modulo e simboli chiave esportati.
- **Test:** eventuale file di test unitario associato.
- **Documentazione:** pagina di documentazione collegata per approfondimenti.

---

## 1. Applicazione Principale, Router, Stile e Configurazione PWA (`src/`, `public/`, radice)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/App.vue`](../../src/App.vue) | Radice dell'albero Vue: boot condizionato a `auth.ready` / `auth.locked`, `LockScreen`, Privacy Screen nello switcher app, coordinamento header, layout, router view, bottom nav, toast, modali e dialoghi di conferma | — | [frontend.md](../architettura/frontend.md) |
| [`src/main.ts`](../../src/main.ts) | Bootstrap dell'app: creazione istanza Vue, registrazione Pinia, Vue Router, vue-i18n, montaggio su `#app`, `auth.init()`, avvio sessione sbloccata e coda `POCKETLY_NAVIGATE` da locked | — | [frontend.md](../architettura/frontend.md) |
| [`src/env.d.ts`](../../src/env.d.ts) | Dichiarazioni di tipo TypeScript per moduli `.vue` e client Vite, e delle costanti di build (`__APP_VERSION__`, `__APP_BUILT_AT__`) | — | [frontend.md](../architettura/frontend.md) |
| [`src/style.css`](../../src/style.css) | Foglio di stile globale basato su Tailwind CSS 4: gettoni di colore con nomi di significato (`bg-surface`, `text-ink-2`, `border-line`, `bg-dock`, `bg-dock-sheet`, `bg-dock-pill`…, valori nelle variabili `--pk-*` che cambiano per `html[data-platform]` e `html[data-theme]`), safe-area scroll padding, classi utility | — | [frontend.md](../architettura/frontend.md) |
| [`src/router/index.ts`](../../src/router/index.ts) | Definizione delle rotte principali, dettaglio ripartizioni e pagine figlie delle Impostazioni (`/impostazioni/:section` con redirect dalle vecchie ancore e `meta.hideYear`), lazy loading viste e metadati dei tab (`TABS`) | — | [frontend.md](../architettura/frontend.md) |
| [`public/push-worker.js`](../../public/push-worker.js) | Service worker Web Push: gestione ricezione eventi push, icona badge e navigazione su click (solo percorsi interni all'app, `safeAppPath`) | — | [NOTIFICHE.md](../NOTIFICHE.md) |
| [`index.html`](../../index.html) | Entry point HTML dell'applicazione PWA, meta tag viewport, thema e aggancio mount Vue | — | [frontend.md](../architettura/frontend.md) |
| [`vite.config.ts`](../../vite.config.ts) | Configurazione bundler Vite, integrazione Workbox PWA, proxy di sviluppo per `/api` verso porta 8787 e costanti di build (versione automatica, ora della build) | — | [deploy.md](../architettura/deploy.md) |
| [`pwa-assets.config.ts`](../../pwa-assets.config.ts) | Configurazione generazione automatica asset e icone PWA | — | [frontend.md](../architettura/frontend.md) |

---

## 2. Modello Dati e Tipi (`src/types/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/types/models.ts`](../../src/types/models.ts) | Modello dati TypeScript (formato 3, `CURRENT_SCHEMA_VERSION`): `FinanceData`, `Cents`, `IsoDate`, `Id`, `OneTimeExpense`, `QuickExpense`, `RecurringExpense`, `Income`, `Loan`, `Repayment`, `Simulation`, `ForecastSettings`, `BudgetSettings` | `services/migration.test.ts` | [modello-dati.md](./modello-dati.md) |

---

## 3. Logica di Dominio Pura (`src/domain/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/domain/calculations.ts`](../../src/domain/calculations.ts) | Calcoli finanziari: `yearSummary`, `monthSummary`, `monthBreakdown`, `forecast`, `estimateCategoryIds`, `estimateMonthlyIncome`, `periodStartMonth`, `variableSpending`, `compareToAverage` (verdetto sopra/in linea/sotto la media), `monthBalanceAfterSavings`, `averageBalanceBefore`, `balanceVsAverage` (giudizio di un mese passato, al netto dei salvadanai), `tagTrends` (confronto periodi e trend per categoria/metodo), `breakdownItems`, `upcomingCharges`, `loanStatus`, `availableYears`, `tagBreakdown` | [`src/domain/calculations.test.ts`](../../src/domain/calculations.test.ts) | [domain.md](./domain.md) |
| [`src/domain/recurrence.ts`](../../src/domain/recurrence.ts) | Regole temporali ricorrenze: `monthlyEquivalent`, `occursIn`, `scheduledDateIn`, `chargeIn` / `chargesBetween` (addebiti veri, con le eccezioni «Solo questo addebito»), `withException`, `normalizeExceptions`, `dueDateIn`, `nextDueDate`, `amountInMonth`, `splitRecurring` (divide una serie da un addebito in poi, collegando le parti con `seriesId`), `moveWindow` (dove si può spostare il giorno di un addebito), `seriesKey`, `groupRecurringSeries` (una spesa per riga), `isActiveInYear` | [`src/domain/recurrence.test.ts`](../../src/domain/recurrence.test.ts) | [domain.md](./domain.md) |
| [`src/domain/budget.ts`](../../src/domain/budget.ts) | Logica budget mensile (`budgetMonth`): consumato, programmato, stato con soglia `BUDGET_WARNING_RATIO`, proiezione a fine mese; suggeritore limiti (`suggestLimits`) | [`src/domain/budget.test.ts`](../../src/domain/budget.test.ts) | [domain.md](./domain.md) |
| [`src/domain/merge.ts`](../../src/domain/merge.ts) | Algoritmo deterministico di merge a 3 vie: `mergeFinanceData`, `deepEqual` (unione per ID interna) | [`src/domain/merge.test.ts`](../../src/domain/merge.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/domain/notifications.ts`](../../src/domain/notifications.ts) | Calcolo promemoria futuri (`calculateUpcomingReminders`), formattazione messaggi (con supporto modalità discreta in `formatReminderMessage`), normalizzazione regole e causa di una notifica di prova fallita (`pushTestCause`, `pushServiceName`) | [`src/domain/notifications.test.ts`](../../src/domain/notifications.test.ts) | [NOTIFICHE.md](../NOTIFICHE.md) |
| [`src/domain/backupReminder.ts`](../../src/domain/backupReminder.ts) | Verifica necessità promemoria backup (`isReminderDue`): dati presenti e cambiati dall'ultimo backup, 7 giorni trascorsi, rinvio | [`src/domain/backupReminder.test.ts`](../../src/domain/backupReminder.test.ts) | [domain.md](./domain.md) |
| [`src/domain/tags.ts`](../../src/domain/tags.ts) | Gestione anagrafiche categorie, metodi e tag: `sortTagsByName` (ordine alfabetico locale), `countTagUsage` (conteggio utilizzi in un solo passaggio), `filterAndSortTags` (ricerca senza accenti/maiuscole, filtro in uso/non usate, ordinamento A–Z o più usate), `groupTagsByLetter` e `suggestTags` (proposte del campo dei tag nei moduli) | [`src/domain/tags.test.ts`](../../src/domain/tags.test.ts) | [domain.md](./domain.md) |
| [`src/domain/defaults.ts`](../../src/domain/defaults.ts) | Inizializzazione dati: `createEmptyData` e `createDefaultData` con categorie e metodi predefiniti | — | [domain.md](./domain.md) |
| [`src/domain/savings.ts`](../../src/domain/savings.ts) | Gestione salvadanai e obiettivi di risparmio: importo accantonato dai movimenti (`savedAmounts`, `withSavedAmounts`), quanto è andato nei salvadanai in un periodo (`savedBetween`), `calculateMonthsRemaining`, `calculateRemainingAmount`, `calculateSavingsQuota`, `calculateGoalProgress`, `goalStatus`, `savingsSummary`, `sortSavingsGoals` | [`src/domain/savings.test.ts`](../../src/domain/savings.test.ts) | [domain.md](./domain.md) |
| [`src/domain/search.ts`](../../src/domain/search.ts) | Ricerca globale Omnisearch (`searchFinance`): ricerca full-text per token su spese, ricorrenti (una riga per serie), entrate, prestiti e salvadanai | [`src/domain/search.test.ts`](../../src/domain/search.test.ts) | [domain.md](./domain.md) |

---

## 4. State Management Pinia (`src/stores/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/stores/finance.ts`](../../src/stores/finance.ts) | Store centrale: gestione stato reattivo `FinanceData`, anno/mese correnti, computeds di bilancio e mutazioni CRUD; `loadError` blocca salvataggio e sincronizzazione se i dati salvati non si leggono; `init()` eseguito una volta sola, `dispose()` per fermare salvataggio automatico e listener e `resetForLock()` per azzerare anche `data` in RAM al blocco | [`src/stores/finance.test.ts`](../../src/stores/finance.test.ts) | [frontend.md](../architettura/frontend.md) |
| [`src/stores/sync.ts`](../../src/stores/sync.ts) | Store di sincronizzazione: modalità legacy (`serverKey`) e account (`AccountSyncConfigData` con `vaultId` + `vaultDEK` su `/api/vaults/{vaultId}/sync`), cifratura at-rest in `'sync-config'` via `localVault`, polling, `pauseForLock()` e gestione errori (`sessionExpired`, `legacyRetired`) | [`src/stores/sync.test.ts`](../../src/stores/sync.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/stores/notifications.ts`](../../src/stores/notifications.ts) | Store notifiche: permessi browser, sottoscrizione Web Push (legacy o `/api/vaults/{vaultId}/push/*` via `createVaultPushApi`), scheduler locale, modalità discreta (`discreet`, `setDiscreet`) e sync pianificazione push; `init()` idempotente, `cleanup()` toglie listener e timer; iPhone/iPad riconosciuti con `detectPlatform` | [`src/stores/notifications.test.ts`](../../src/stores/notifications.test.ts) | [NOTIFICHE.md](../NOTIFICHE.md) |
| [`src/stores/backup.ts`](../../src/stores/backup.ts) | Store promemoria backup: salva in IndexedDB (`'backup-meta'`) un `BackupMeta` con data e impronta dei dati dell'ultimo backup, segnala modifiche non salvate; `init()` idempotente e `cleanup()` al blocco | `services/backup.test.ts` | [frontend.md](../architettura/frontend.md) |
| [`src/stores/auth.ts`](../../src/stores/auth.ts) | Store autenticazione (`useAuthStore`): blocco locale (`'auth-local-config'`, `unlockWithPassphrase`/`Pin`/`Biometric`, `lock()`, auto-lock, coda `POCKETLY_NAVIGATE`) + sessione account Zero-Knowledge in RAM (`registerAccount`, `loginAccount`, `refreshSession` single-flight offline-first, `changeAccountPassword`, `recoverAccount`, `listSessions`/`revokeSession`, admin/vault helpers) | [`src/stores/auth.test.ts`](../../src/stores/auth.test.ts) | [autenticazione.md](../architettura/autenticazione.md) |
| [`src/stores/appearance.ts`](../../src/stores/appearance.ts) | Aspetto dell'app: piattaforma (automatica o scelta: iPhone, Android, PC) e tema (sistema, chiaro, scuro), salvati in `localStorage` (`'appearance-platform'`, `'appearance-theme'`) e applicati a `<html>` come `data-platform` e `data-theme` | — | [frontend.md](../architettura/frontend.md) |
| [`src/stores/ui.ts`](../../src/stores/ui.ts) | Store interfaccia utente: toast temporanei (con eventuali pulsanti di azione; errori e messaggi con pulsanti restano 10 secondi, fermi mentre li si usa, e si chiudono con `dismissToast`), apertura del modulo rapido (`quickAddOpen`, `quickAddPreset`, `quickEditExpense`), azione "+" contestuale alla pagina (`pageAction`, `setPageAction`, `clearPageAction`, `triggerPrimaryAdd`) e richieste di conferma (`confirm`, con `cancelLabel` facoltativo) | [`src/stores/ui.test.ts`](../../src/stores/ui.test.ts) | [frontend.md](../architettura/frontend.md) |

---

## 5. Viste dell'Applicazione (`src/views/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/views/DashboardView.vue`](../../src/views/DashboardView.vue) | Vista principale (`/`): saldo, verdetti rispetto alla media (`compareToAverage`), ripartizioni, prossime scadenze modificabili con i moduli, delega tasti a `MonthSelector` | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/OneTimeView.vue`](../../src/views/OneTimeView.vue) | Vista spese una tantum (`/una-tantum`): lista spese, filtro per mese, filtro e spaccato per tag (`TagFilterPanel` + `useTagFilteredEntries`) | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/RecurringView.vue`](../../src/views/RecurringView.vue) | Vista spese ricorrenti (`/ricorrenti`): una riga per spesa (`recurringSeriesOfYear`), «Storico» dei periodi, costo equivalente mensile della parte in corso e configurazione promemoria | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/IncomeView.vue`](../../src/views/IncomeView.vue) | Vista entrate (`/entrate`): registrazione e consultazione delle entrate dell'anno, filtro e spaccato per tag (`TagFilterPanel` + `useTagFilteredEntries`) | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/BudgetView.vue`](../../src/views/BudgetView.vue) | Vista pianificazione (`/budget`): gestione limiti mensili per categoria e salvadanai/obiettivi di risparmio con quote consigliate e barre di avanzamento | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/LoansView.vue`](../../src/views/LoansView.vue) | Vista prestiti (`/prestiti`): tracciamento crediti e debiti, storico rimborsi parziali e saldo residuo | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/ForecastView.vue`](../../src/views/ForecastView.vue) | Vista previsioni (`/previsioni`): proiezione fino a dicembre, simulazioni d'acquisto, stima automatica/manuale | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/SettingsView.vue`](../../src/views/SettingsView.vue) | Vista impostazioni (`/impostazioni` e `/impostazioni/:section`): indice raggruppato su mobile e layout master-detail con indice fisso a sinistra su PC sulle 10 sezioni (inclusa `/impostazioni/sicurezza`), navigazione «Indietro» e azione «+» contestuale (`usePageAction`) | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/views/BreakdownDetailView.vue`](../../src/views/BreakdownDetailView.vue) | Dettaglio ripartizioni (`/dettaglio/:kind/:id`): voci analitiche modificabili con i moduli, stato "non trovato", a11y focus heading, ritorno alla dashboard | — | [componenti-e-viste.md](./componenti-e-viste.md) |

---

## 6. Componenti UI (`src/components/`)

| File | Responsabilità | Documentazione |
|---|---|---|
| [`src/components/AppHeader.vue`](../../src/components/AppHeader.vue) | Barra superiore per piattaforma (iPhone: traslucida con anno; Android: top app bar con il nome della pagina; PC: barra chiara con marchio), ricerca Omnisearch, stato sincronizzazione e azione "+" da `md` in su (sotto `md` sta nella barra inferiore) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/BackupReminder.vue`](../../src/components/BackupReminder.vue) | Banner sopra le pagine (non sull'indice delle Impostazioni né in Dati e backup) che avvisa se non si effettua un backup da molti giorni e porta al riquadro del backup | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/BalancePanel.vue`](../../src/components/BalancePanel.vue) | Pannello saldo: una sola cifra grande (previsto o saldo finale) con il saldo di oggi in una frase e la riga della stima; colore neutro se è positiva solo grazie alla stima, rosso solo sotto zero; entrate e uscite con i verdetti rispetto alla media e il conto "Come si arriva a questa cifra"; la riga dei salvadanai che porta a Budget → Salvadanai | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/BaseModal.vue`](../../src/components/BaseModal.vue) | Modale generica accessibile: focus sul titolo e ritorno all'origine, resto dell'app `inert`, pila di finestre sovrapposte, conferma prima di chiudere se `dirty`, blocco scroll di sfondo e adattamento a `visualViewport` (`modalViewport.ts`), intestazione fissa e corpo scorrevole solo in verticale; foglio con la forma della piattaforma, su iPhone barra "Annulla · titolo · Fine" con `formId` | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/BottomNav.vue`](../../src/components/BottomNav.vue) | Barra di navigazione inferiore/laterale per piattaforma: sotto `md` dock flottante (iOS Liquid Glass con orb "+" affiancato, Android M3 Expressive con FAB e Modal Bottom Sheet "Altro", PC floating dock centrato con "+" integrato), Cerca rapido, "+" contestuale alla pagina, avvisi Impostazioni e `navParent`; da `md` in su sidebar fissa | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/BreakdownList.vue`](../../src/components/BreakdownList.vue) | Ripartizione percentuale delle spese per categoria o per metodo di pagamento con indicatori discreti di trend | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/BudgetBar.vue`](../../src/components/BudgetBar.vue) | Barra progressiva colorata per il monitoraggio visivo dei limiti di spesa | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/ConfirmHost.vue`](../../src/components/ConfirmHost.vue) | Host globale per i dialoghi di conferma dello store `ui` (es. eliminazione), con etichetta di rinuncia personalizzabile | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/EntryList.vue`](../../src/components/EntryList.vue) | Contenitore standard per liste di transazioni con stato vuoto e totale in fondo | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/EntryRow.vue`](../../src/components/EntryRow.vue) | Singola riga di transazione: sul PC matita e cestino, sul telefono tutta la riga apre la modifica (› su iPhone, iniziale su Android) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/FieldError.vue`](../../src/components/FieldError.vue) | Messaggio d'errore sotto un campo dei moduli (`role="alert"`, collegato al campo con `aria-describedby`) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/LoanForm.vue`](../../src/components/LoanForm.vue) | Modulo di creazione/modifica prestito (tipo dato/ricevuto, importo, date, note) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/MonthSelector.vue`](../../src/components/MonthSelector.vue) | Unico selettore del periodo (anno e mese insieme, menu raggruppato per anno con «Tutto il 2026») con la forma della piattaforma (iPhone: titolo-menu e ‹ ›; Android: ‹ chip-menu ›; PC: frecce e menu): listener tastiera globali ← →, preservazione focus, ‹ › che cambiano anno sull'anno intero | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/NotificationRulesEditor.vue`](../../src/components/NotificationRulesEditor.vue) | Editor multi-regola di promemoria (giorni prima e orario) per spese ricorrenti | [NOTIFICHE.md](../NOTIFICHE.md) |
| [`src/components/NotificationSettings.vue`](../../src/components/NotificationSettings.vue) | Pannello impostazioni notifiche: permessi browser, Web Push, modalità discreta (`discreet`) e test notifica | [NOTIFICHE.md](../NOTIFICHE.md) |
| [`src/components/PageHeader.vue`](../../src/components/PageHeader.vue) | Intestazione di ciascuna vista: titolo grande su iPhone, solo per lettori di schermo su Android (il nome sta nella barra in alto), medio sul PC; pulsante "Aggiungi" (`page-add`) pieno sul PC, tenue a pillola sul telefono | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/QuickExpenseBar.vue`](../../src/components/QuickExpenseBar.vue) | Barra/riquadro degli inserimenti rapidi di spese variabili (1-tap per importo fisso con toast Modifica/Annulla, apertura/precompilazione modulo per importo libero, con segnaposto «… €» al posto della cifra, o `✎`) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/QuickExpenseForm.vue`](../../src/components/QuickExpenseForm.vue) | Modulo modale di creazione e modifica di un inserimento rapido (`QuickExpense`, importo fisso facoltativo) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/QuickExpenseManager.vue`](../../src/components/QuickExpenseManager.vue) | Scheda di gestione inserimenti rapidi nelle Impostazioni (aggiunta, modifica, riordino ed eliminazione) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/RecurringForm.vue`](../../src/components/RecurringForm.vue) | Modulo di inserimento/modifica spesa ricorrente, frequenze e promemoria; aperto da un addebito sceglie tra «Solo questo addebito» (eccezione: importo, giorno o salto), «Da questo addebito in poi» (`splitRecurring`) e «Tutta la spesa», con «Elimina…» a tre scelte | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/RepaymentForm.vue`](../../src/components/RepaymentForm.vue) | Modulo per aggiungere un rimborso parziale a un prestito esistente | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/SavingsDepositModal.vue`](../../src/components/SavingsDepositModal.vue) | Modale per versamenti rapidi (+10€, +50€, +100€ o importo libero) e prelievi da un salvadanaio | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/SavingsGoalForm.vue`](../../src/components/SavingsGoalForm.vue) | Modulo modale per la creazione e modifica di un salvadanaio / obiettivo di risparmio con scelta data, importo e colore | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/SearchModal.vue`](../../src/components/SearchModal.vue) | Modale di ricerca globale Omnisearch con input live, conteggio e navigazione verso la vista della voce trovata | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/settings/SettingsAboutSection.vue`](../../src/components/settings/SettingsAboutSection.vue) | Sezione Informazioni delle Impostazioni: versione, verifica aggiornamenti PWA, ricarica forzata dal server e stato privacy/archiviazione persistente | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/settings/SettingsAppearanceSection.vue`](../../src/components/settings/SettingsAppearanceSection.vue) | Sezione Aspetto e lingua delle Impostazioni: stile piattaforma, tema chiaro/scuro, lingua e riarmonizzazione colori delle etichette | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/settings/SettingsDataSection.vue`](../../src/components/settings/SettingsDataSection.vue) | Sezione Dati e backup delle Impostazioni: backup JSON cifrato/in chiaro (`#backup`), esportazione Excel/CSV e importazione da Excel con anteprima | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/settings/SettingsSecuritySection.vue`](../../src/components/settings/SettingsSecuritySection.vue) | Sezione Sicurezza delle Impostazioni (`/impostazioni/sicurezza`): blocco locale e cifratura at-rest, auto-lock, «Blocca ora», PIN, biometria WebAuthn PRF (con nota su host IP Proxmox) e cambio passphrase | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/settings/SettingsIndex.vue`](../../src/components/settings/SettingsIndex.vue) | Indice raggruppato delle Impostazioni con righe di stato in tempo reale (incluso stato blocco locale `auth`) e pallini di avviso (lista per piattaforma su mobile, colonna laterale sticky su PC) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/SubmitButton.vue`](../../src/components/SubmitButton.vue) | Pulsante submit uniforme; con `cancelLabel` affianca un pulsante "Annulla" esplicito; forma per piattaforma (su iPhone nessuno: sono nella barra del foglio) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/SyncSettings.vue`](../../src/components/SyncSettings.vue) | Pannello impostazioni di sincronizzazione: inserimento chiave, connessione e reset | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/components/TagFilterPanel.vue`](../../src/components/TagFilterPanel.vue) | Filtro per tag di Spese ed Entrate: barra dei tag dell'anno, riepilogo per tag comprimibile, riquadro del tag scelto con totale dell'anno | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/TagBadge.vue`](../../src/components/TagBadge.vue) | Badge colorato per categoria, metodo o tag con lookup automatico dal nome; con `clickable` è un `<button>` | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/TagInput.vue`](../../src/components/TagInput.vue) | Campo dei tag nei moduli che cerca e crea (combobox): proposte sotto il campo, «Crea #nome», tag scelti come pillole con la ✕ | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/TagManager.vue`](../../src/components/TagManager.vue) | Gestore anagrafica categorie, metodi e tag: aggiunta in cima, ricerca live, filtri in uso/non usate, ordinamento A–Z / più usate, raggruppamento per lettera e griglia 2 colonne su PC, modifica in `BaseModal` con tavolozza e cancellazione con riassegnazione | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/TagSelect.vue`](../../src/components/TagSelect.vue) | Menu a tendina standard per la selezione di una categoria o metodo di pagamento | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/LoadErrorScreen.vue`](../../src/components/LoadErrorScreen.vue) | Al posto delle pagine quando i dati salvati non si leggono: spiega che non è stato cancellato niente, «Riprova» e «Scarica i dati salvati» | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/LockScreen.vue`](../../src/components/LockScreen.vue) | Schermata di sblocco locale a tutto schermo (`auth.locked`): biometria WebAuthn PRF, PIN isolato e passphrase compatibile con password manager (solo gettoni semantici) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/ToastHost.vue`](../../src/components/ToastHost.vue) | Host overlay per visualizzare notifiche toast a scomparsa | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/TransactionForm.vue`](../../src/components/TransactionForm.vue) | Modulo versatile per inserimento/modifica spese una tantum o entrate | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/components/UpdatePrompt.vue`](../../src/components/UpdatePrompt.vue) | Notifica non invasiva e gestione ciclo di vita aggiornamenti Service Worker e risvegli iOS | [frontend.md](../architettura/frontend.md) |
| [`src/components/WelcomePanel.vue`](../../src/components/WelcomePanel.vue) | Pannello di primo benvenuto mostrato quando non ci sono ancora dati inseriti | [componenti-e-viste.md](./componenti-e-viste.md) |

---

## 7. Servizi I/O e Crittografia (`src/services/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/services/authCrypto.ts`](../../src/services/authCrypto.ts) | Primitive crittografiche client: `PBKDF2-SHA-256` 600k NFC, `HKDF-SHA-256` (`deriveAccountKeys` `authKey` ⊥ `masterEncKey`), policy Master Password ≥ 12 (`evaluateMasterPasswordStrength`), ECDH P-256 (`generateUserEcdhKeyPair`), `vaultDEK` (`wrapVaultDek`/`unwrapVaultDek`), Recovery Key Base32 (`PKLY-...`), wrap local/PIN/WebAuthn PRF | [`src/services/authCrypto.test.ts`](../../src/services/authCrypto.test.ts) | [autenticazione.md](../architettura/autenticazione.md) |
| [`src/services/localVault.ts`](../../src/services/localVault.ts) | Cifratura opzionale at-rest AES-256-GCM per IndexedDB (`EncryptedLocalRecord`, `EncryptedSyncConfigRecord` legacy e account su `'finance-data'` e `'sync-config'`), detentore chiave in RAM e migrazione atomica chiaro ↔ cifrato | [`src/services/localVault.test.ts`](../../src/services/localVault.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/http.ts`](../../src/services/http.ts) | Trasporto HTTP comune (`createHttpClient`, `createAuthenticatedHttpClient` con refresh su 401 e fail-fast offline, errori `HttpAuthError`, `HttpForbiddenError`, `HttpGoneError`, `HttpBlockedError`, `HttpApiError`, `HttpUnreachableError`) | [`src/services/http.test.ts`](../../src/services/http.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/auth/api.ts`](../../src/services/auth/api.ts) | Client REST v2 (`createAuthApi`) per `/api/health`, `/api/auth/*`, `/api/sessions/*`, `/api/admin/*`, `/api/vaults/*` con `credentials: 'same-origin'` e header CSRF `X-Pocketly-Client: 1` | [`src/services/auth/api.test.ts`](../../src/services/auth/api.test.ts) | [autenticazione.md](../architettura/autenticazione.md) |
| [`src/services/storage.ts`](../../src/services/storage.ts) | Interfaccia `DataStore` e implementazione `deviceDataStore` per salvataggio su IndexedDB con cifratura trasparente at-rest tramite `localVault` e preservazione di `readStoredDataRaw` | [`src/services/storage.test.ts`](../../src/services/storage.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/backup.ts`](../../src/services/backup.ts) | Esportazione/importazione file di backup (JSON in chiaro o cifrato con password) | [`src/services/backup.test.ts`](../../src/services/backup.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/backupCrypto.ts`](../../src/services/backupCrypto.ts) | Crittografia client-side: `EncryptedBackup` v1 (`MIN_PASSWORD_LENGTH = 8` PBKDF2 + AES-GCM) ed `EncryptedBackupV2` (`encryptWithVaultDek`/`decryptWithVaultDek` con AAD su `vaultId` e `gzip` opzionale) | [`src/services/backup.test.ts`](../../src/services/backup.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/migration.ts`](../../src/services/migration.ts) | Migrazione dei formati (prototipi -> corrente, 2 -> 3) e parsing difensivo `parseBackup` contro dati malformati; `NewerFormatError` per i formati più nuovi | [`src/services/migration.test.ts`](../../src/services/migration.test.ts) | [modello-dati.md](./modello-dati.md) |
| [`src/services/excelImport.ts`](../../src/services/excelImport.ts) | Parsing client-side di file Excel `.xlsx` e conversione diretta in voci Pocketly | [`src/services/excelImport.test.ts`](../../src/services/excelImport.test.ts) | [IMPORTA_DA_EXCEL.md](../IMPORTA_DA_EXCEL.md) |
| [`src/services/exportData.ts`](../../src/services/exportData.ts) | Esportazione tabellare strutturata per sezioni in Excel (.xlsx a più fogli) e CSV (`escapeCsvField`: apostrofo davanti ai testi che Excel leggerebbe come formula); testi (promemoria, addebiti saltati o cambiati) dalle traduzioni dell'app nella lingua scelta; le parti di una ricorrente divisa restano in fila | [`src/services/exportData.test.ts`](../../src/services/exportData.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/xlsx/workbook.ts`](../../src/services/xlsx/workbook.ts) | Lettore XML del workbook Excel per fogli di calcolo `.xlsx` | `services/excelImport.test.ts` | [IMPORTA_DA_EXCEL.md](../IMPORTA_DA_EXCEL.md) |
| [`src/services/xlsx/writer.ts`](../../src/services/xlsx/writer.ts) | Scrittore di fogli di calcolo Excel `.xlsx` multi-foglio conforme ad OpenXML; `escapeXml` toglie i caratteri di controllo che renderebbero il file illeggibile | [`src/services/xlsx/writer.test.ts`](../../src/services/xlsx/writer.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/xlsx/zip.ts`](../../src/services/xlsx/zip.ts) | Decompressione ZIP in memoria per l'estrazione dei file XML interni ad XLSX | `services/excelImport.test.ts` | [IMPORTA_DA_EXCEL.md](../IMPORTA_DA_EXCEL.md) |
| [`src/services/xlsx/zipWriter.ts`](../../src/services/xlsx/zipWriter.ts) | Creazione archivi ZIP in puro TypeScript per cartelle Excel e archivi CSV; se la compressione non riesce il file resta non compresso (metodo 0) | [`src/services/xlsx/writer.test.ts`](../../src/services/xlsx/writer.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/sync/api.ts`](../../src/services/sync/api.ts) | Chiamate HTTP verso `/api/sync` (legacy, 410 → `HttpGoneError`), `/api/health` (`getSyncServerInfo`) e `/api/vaults/{vaultId}/sync` (`createVaultSyncApi`) attraverso `services/http.ts` | `services/sync/engine.test.ts` | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/sync/engine.ts`](../../src/services/sync/engine.ts) | Orchestratore sincronizzazione: pull, merge a 3 vie su base comune, cifratura legacy v1 e `VaultSyncCipher` v2 (`vaultDEK` + `gzip`) | [`src/services/sync/engine.test.ts`](../../src/services/sync/engine.test.ts) | [dati-e-sincronizzazione.md](../architettura/dati-e-sincronizzazione.md) |
| [`src/services/notifications/api.ts`](../../src/services/notifications/api.ts) | Chiamate HTTP verso `/api/push/*` (legacy) e `/api/vaults/{vaultId}/push/*` (`createVaultPushApi`) attraverso `services/http.ts` | `stores/notifications.test.ts` | [NOTIFICHE.md](../NOTIFICHE.md) |
| [`src/services/notifications/webpushCrypto.ts`](../../src/services/notifications/webpushCrypto.ts) | Crittografia Web Push RFC 8291 (`aes128gcm`) sul browser via Web Crypto API nativa (Base64 da `utils/base64.ts`) | [`src/services/notifications/webpushCrypto.test.ts`](../../src/services/notifications/webpushCrypto.test.ts) | [NOTIFICHE.md](../NOTIFICHE.md) |

---

## 8. Utility e Composables (`src/utils/`, `src/composables/`, `src/i18n/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`src/composables/useConfirmDelete.ts`](../../src/composables/useConfirmDelete.ts) | Composable per richiedere conferma utente prima di eliminare voci | — | [frontend.md](../architettura/frontend.md) |
| [`src/composables/useAppUpdate.ts`](../../src/composables/useAppUpdate.ts) | Stato condiviso degli aggiornamenti dell'app (`updateReady`, `reloadPending`) e regole: `checkForUpdate` aspetta l'installazione, `applyUpdate`, ricarica solo della finestra che l'ha chiesto | — | [frontend.md](../architettura/frontend.md) |
| [`src/composables/useFormErrors.ts`](../../src/composables/useFormErrors.ts) | Errori dei moduli campo per campo (`useFormErrors`: `errors`, `attrs`, `amount`, `required`, `set`, `focusFirst`), al posto della validazione del browser | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/composables/useTrendText.ts`](../../src/composables/useTrendText.ts) | Testi, icona e colori del confronto con i mesi precedenti (`tagTrends`), condivisi da `BreakdownList` e `BreakdownDetailView` | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/composables/useTagFilteredEntries.ts`](../../src/composables/useTagFilteredEntries.ts) | Stato del filtro per tag di Spese ed Entrate: tag scelto, voci mostrate e totale, totale annuo del tag, ripartizione `tagBreakdown`, tag dell'anno con conteggio del periodo in un passaggio, `revealEntry` per `useHighlight` | [`src/composables/useTagFilteredEntries.test.ts`](../../src/composables/useTagFilteredEntries.test.ts) | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/composables/useHighlight.ts`](../../src/composables/useHighlight.ts) | Voce aperta dalla ricerca (`?highlight=`): la porta in vista, la segna per qualche secondo e toglie il parametro dall'indirizzo | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/composables/useDirty.ts`](../../src/composables/useDirty.ts) | Tracciamento modifiche non salvate dei moduli (`useDirty`: `dirty`, `reset`), usato da `BaseModal` per chiedere conferma prima di chiudere | — | [frontend.md](../architettura/frontend.md) |
| [`src/composables/useMonthStep.ts`](../../src/composables/useMonthStep.ts) | Periodo prima e dopo: mese per mese (con cambio d'anno e `effectiveMonth` opzionale per viste sempre mensili come il Budget), o anno per anno sull'anno intero | [`src/composables/useMonthStep.test.ts`](../../src/composables/useMonthStep.test.ts) | [frontend.md](../architettura/frontend.md) |
| [`src/composables/useQuickExpenseTrigger.ts`](../../src/composables/useQuickExpenseTrigger.ts) | Azione condivisa degli inserimenti rapidi: 1-tap con toast Modifica/Annulla se importo fisso, apertura/precompilazione modulo altrimenti | — | [componenti-e-viste.md](./componenti-e-viste.md) |
| [`src/composables/usePageAction.ts`](../../src/composables/usePageAction.ts) | Registrazione reattiva dell'azione "+" contestuale della vista attiva con token `symbol` sicuro nei cambi rotta (`ui.setPageAction` / `ui.clearPageAction`) | `stores/ui.test.ts` | [frontend.md](../architettura/frontend.md) |
| [`src/i18n/index.ts`](../../src/i18n/index.ts) | Configurazione i18n, selettore lingua (`setLocale`) e composable helper `useFormat` (`money`, `moneyWhole`, `amountInput`, `date`, `month`, `percent`) | — | [frontend.md](../architettura/frontend.md) |
| [`src/i18n/it.ts`](../../src/i18n/it.ts) | Traduzioni in lingua italiana | `scripts/docs-check.mjs` | [frontend.md](../architettura/frontend.md) |
| [`src/i18n/en.ts`](../../src/i18n/en.ts) | Traduzioni in lingua inglese | `scripts/docs-check.mjs` | [frontend.md](../architettura/frontend.md) |
| [`src/utils/base64.ts`](../../src/utils/base64.ts) | Base64 e base64url condivisi dai moduli di cifratura (`bytesToBase64`, `base64ToBytes`, `bytesToBase64Url`, `base64UrlToBytes`, usati da `backupCrypto.ts`, `webpushCrypto.ts`, `authCrypto.ts`, `localVault.ts`) | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | — |
| [`src/utils/clone.ts`](../../src/utils/clone.ts) | Copia profonda di dati JSON (`clonePlain`), usata prima di salvare in IndexedDB e per le istantanee della sincronizzazione | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | — |
| [`src/utils/colors.ts`](../../src/utils/colors.ts) | Tavolozza OKLCH in equilibrio (`PALETTE`, `OTHER_COLOR`), tinta più lontana per le voci nuove (`pickUniqueColor`), riarmonizzazione (`harmonizedColors`), etichette leggibili (`badgeColors`) | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | — |
| [`src/utils/dates.ts`](../../src/utils/dates.ts) | Utility per date IsoDate: parsing `YYYY-MM-DD`, formattazione, calcolo indici mese, `addDays`, `daysInMonth`, `lastDayOfMonth` (usate anche da `excelImport.ts`) | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | [modello-dati.md](./modello-dati.md) |
| [`src/utils/hash.ts`](../../src/utils/hash.ts) | Calcolo fingerprint e digest SHA-256 su stringhe | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | — |
| [`src/utils/id.ts`](../../src/utils/id.ts) | Generatore di ID unici casuali (`newId`) per entità e transazioni | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | [modello-dati.md](./modello-dati.md) |
| [`src/utils/platform.ts`](../../src/utils/platform.ts) | Riconoscimento della piattaforma dal browser (`detectPlatform`: iOS, anche iPad che si presenta come Mac; Android; altrimenti PC) | [`src/utils/platform.test.ts`](../../src/utils/platform.test.ts) | [frontend.md](../architettura/frontend.md) |
| [`src/utils/navStatus.ts`](../../src/utils/navStatus.ts) | Risoluzione deterministica dell'avviso prioritario per Impostazioni / Altro (`resolveSettingsAlert`: errore sync, aggiornamento PWA, promemoria backup) | [`src/utils/navStatus.test.ts`](../../src/utils/navStatus.test.ts) | [frontend.md](../architettura/frontend.md) |
| [`src/utils/settingsSections.ts`](../../src/utils/settingsSections.ts) | Registro tipizzato delle 10 sezioni e dei 4 gruppi delle Impostazioni (`SETTINGS_SECTIONS`, `SETTINGS_GROUPS`, `DEFAULT_DESKTOP_SECTION`, `isSettingsSection`, `getSettingsSection`) | [`src/utils/settingsSections.test.ts`](../../src/utils/settingsSections.test.ts) | [frontend.md](../architettura/frontend.md) |
| [`src/utils/money.ts`](../../src/utils/money.ts) | Conversione tra stringhe valutarie dell'utente e interi in centesimi: `toCents` (virgola o punto), `centsToInput` (separatore della lingua), `formatCents` | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | [modello-dati.md](./modello-dati.md) |
| [`src/utils/modalViewport.ts`](../../src/utils/modalViewport.ts) | Gestione viewport e blocco scroll delle finestre modali su iOS/mobile: `readVisualViewportBox`, `createBackgroundScrollLock`, `shouldPreventModalTouchMove`, `findModalScrollables`, `refreshHorizontalScrollers`, `createHorizontalDragFallback`, `isRangeInput` | [`src/utils/modalViewport.test.ts`](../../src/utils/modalViewport.test.ts) | [frontend.md](../architettura/frontend.md) |
| [`src/utils/uuidv5.ts`](../../src/utils/uuidv5.ts) | Generatore di UUID v5 deterministici basati su namespace e stringa | [`src/utils/utils.test.ts`](../../src/utils/utils.test.ts) | — |

---

## 9. Backend Python (`server/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`server/main.py`](../../server/main.py) | Server HTTP REST v2 in Python: routing account/auth/vault, compatibilità dual-mode `legacy`/`accounts`, rate limit (`Failures`, `DualRateLimiter`), worker push dispatch (`PushStore`) | [`server/test_main.py`](../../server/test_main.py) | [backend.md](../architettura/backend.md) |
| [`server/db.py`](../../server/db.py) | Persistenza SQLite WAL multi-tenant (`Database`, schema completo `pocketly.db`, transazioni `BEGIN IMMEDIATE`, migrazione zero-data-loss da JSON legacy) | [`server/test_db.py`](../../server/test_db.py) | [backend.md](../architettura/backend.md) |
| [`server/auth.py`](../../server/auth.py) | Motore auth Zero-Knowledge (`AuthService`: `scrypt`, salt sintetico anti-enumerazione, access token HMAC + cache revoche, cookie `HttpOnly` refresh rotation con rilevamento reuse, CSRF `Origin` vs `Host`, `DualRateLimiter`) | [`server/test_auth.py`](../../server/test_auth.py) | [autenticazione.md](../architettura/autenticazione.md) |
| [`server/cli.py`](../../server/cli.py) | CLI di amministrazione self-hosted Zero-Dependency (`run_cli`: `--create-invite [--admin]`, `--list-invites`, `--revoke-invite`, `--create-reset`) | [`server/test_auth.py`](../../server/test_auth.py) | [backend.md](../architettura/backend.md) |
| [`server/webpush.py`](../../server/webpush.py) | Implementazione Web Push RFC 8291/8292: curve P-256, firma ECDSA VAPID, validazione aes128gcm | [`server/test_main.py`](../../server/test_main.py) | [backend.md](../architettura/backend.md) |
| [`server/test_db.py`](../../server/test_db.py) | Test unitari su schema WAL, vincoli FK/cascade, isolamento multi-vault, concorrenza e migrazione JSON legacy | — | [backend.md](../architettura/backend.md) |
| [`server/test_auth.py`](../../server/test_auth.py) | Test completi auth v2: dual-mode `410 Gone`, anti-enumerazione, refresh rotation/reuse, CSRF senza `Referer`, revoca immediata + push, isolamento multi-vault, rate limit doppio asse, log sanitizzati e CLI | — | [autenticazione.md](../architettura/autenticazione.md) |

---

## 10. Script di Supporto (`scripts/`)

| File | Responsabilità | Test | Documentazione |
|---|---|---|---|
| [`scripts/xlsx_to_pocketly.py`](../../scripts/xlsx_to_pocketly.py) | Script CLI per la migrazione e conversione di fogli Excel complessi in JSON compatibile | — | [IMPORTA_DA_EXCEL.md](../IMPORTA_DA_EXCEL.md) |
| [`scripts/python.mjs`](../../scripts/python.mjs) | Avvia Python in modo portabile (`python3`, `python` o `py -3`) per `test:server` | — | [AGENTS.md](../../AGENTS.md) |
| [`scripts/docs-check.mjs`](../../scripts/docs-check.mjs) | Script di validazione continua: link markdown, censimento file in mappa codice, simmetria i18n, `source-files` dei front-matter esistenti, niente colori fissi Tailwind in `src/` (Invariante #8) | — | [AGENTS.md](../../AGENTS.md) |

---

## 11. Infrastruttura e Deploy (`deploy/proxmox/`)

| File | Responsabilità | Documentazione |
|---|---|---|
| [`deploy/proxmox/README.md`](../../deploy/proxmox/README.md) | Guida passo passo per deploy su Proxmox LXC Debian | [deploy.md](../architettura/deploy.md) |
| [`deploy/proxmox/install-sync.sh`](../../deploy/proxmox/install-sync.sh) | Script di installazione automatica (Nginx, utente `pocketly`, cartelle `/var/lib/pocketly`) | [deploy.md](../architettura/deploy.md) |
| [`deploy/proxmox/make-cert.sh`](../../deploy/proxmox/make-cert.sh) | Generatore di CA locale ECDSA P-384 vincolata al singolo IP (`nameConstraints`, `ca.key` cifrata fuori dal container) e certificato TLS ECDSA P-256 con supporto `CA_KEY` e `--new-ca` | [deploy.md](../architettura/deploy.md) |
| [`deploy/proxmox/pocketly-sync.service`](../../deploy/proxmox/pocketly-sync.service) | Definizione della systemd unit con parametri di sicurezza sandboxing | [deploy.md](../architettura/deploy.md) |
| [`deploy/proxmox/publish.sh`](../../deploy/proxmox/publish.sh) | Script per la compilazione frontend e rilascio locale su directory web | [deploy.md](../architettura/deploy.md) |
| [`deploy/proxmox/update.sh`](../../deploy/proxmox/update.sh) | Script di aggiornamento Git, build, allineamento Nginx (copia in `.bak`, ripristino se `nginx -t` fallisce) e riavvio servizi | [deploy.md](../architettura/deploy.md) |
| [`deploy/proxmox/nginx/pocketly.conf`](../../deploy/proxmox/nginx/pocketly.conf) | Configurazione Virtual Host Nginx per reverse proxy e caching PWA | [deploy.md](../architettura/deploy.md) |
