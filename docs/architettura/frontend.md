---
source-files:
  - src/App.vue
  - src/main.ts
  - src/router/index.ts
  - src/style.css
  - src/stores/finance.ts
  - src/stores/sync.ts
  - src/stores/notifications.ts
  - src/stores/backup.ts
  - src/stores/auth.ts
  - src/stores/ui.ts
  - src/composables/useMonthStep.ts
  - src/composables/useConfirmDelete.ts
  - src/composables/useDirty.ts
  - src/composables/useAppUpdate.ts
  - src/composables/usePageAction.ts
  - src/utils/navStatus.ts
  - src/utils/settingsSections.ts
  - src/utils/modalViewport.ts
  - src/components/AppHeader.vue
  - src/components/BalancePanel.vue
  - src/components/BaseModal.vue
  - src/components/BottomNav.vue
  - src/components/LockScreen.vue
  - src/components/MonthSelector.vue
  - src/components/SubmitButton.vue
  - src/components/ToastHost.vue
  - src/components/UpdatePrompt.vue
  - src/components/settings/SettingsIndex.vue
  - src/components/settings/SettingsDataSection.vue
  - src/components/settings/SettingsSecuritySection.vue
  - src/components/settings/VaultSharingSection.vue
  - src/components/settings/SettingsAppearanceSection.vue
  - src/components/settings/SettingsAboutSection.vue
  - src/views/BreakdownDetailView.vue
  - src/views/DashboardView.vue
  - src/views/SettingsView.vue
  - src/i18n/index.ts
  - src/services/authCrypto.ts
  - src/services/localVault.ts
  - vite.config.ts
verified: 2026-12-02
---

# Architettura Frontend

Il frontend di Pocketly è una Single Page Application (SPA) e Progressive Web App (PWA) sviluppata con **Vue 3** e **TypeScript**, servita tramite **Vite**.

---

## 1. Struttura a Strati (Layering)

L'architettura del codice segue una rigorosa separazione delle responsabilità:

```mermaid
graph TD
    Views["Viste (src/views/)"] --> Components["Componenti UI (src/components/)"]
    Views --> Composables["Composables (src/composables/)"]
    Components --> Composables
    Components --> Stores["Stores Pinia (src/stores/)"]
    Views --> Stores
    Composables --> Stores
    Stores --> Domain["Logica di Dominio (src/domain/)"]
    Stores --> Services["Servizi I/O e Storage (src/services/)"]
    Services --> Utils["Utility Pure (src/utils/)"]
    Domain --> Utils
```

1. **Viste (`src/views/`):**
   Rappresentano le 9 pagine accessibili tramite URL (8 schermate principali dai tab di navigazione + 1 vista di dettaglio analitico). Coordinano i componenti e collegano lo stato dello store Pinia alla UI. Non implementano formule matematiche finanziarie o calcoli contabili.
2. **Componenti (`src/components/`):**
   Moduli riutilizzabili per form (`TransactionForm`, `LoanForm`, `RecurringForm`), modali (`BaseModal`), badge di tag (`TagBadge`), grafici a barre (`BudgetBar`), selettori mese (`MonthSelector`), gestione notifiche e toast.
3. **Composables (`src/composables/`):**
   Funzioni di logica reattiva condivisa:
   - `useMonthStep.ts`: il periodo prima o dopo quello scelto. Su un mese, il mese prima o dopo (da dicembre a gennaio dell'anno dopo e viceversa); sull'anno intero (`'all'`), l'anno prima o dopo, sempre intero. Con il parametro opzionale `effectiveMonth` una vista sempre mensile (`BudgetView.vue`) può partire dal mese mostrato anche quando altrove è scelto `'all'`, aggiornando comunque `finance.selectedMonth` su `go`. Si passa solo ad anni presenti in `finance.years`. È condiviso tra le frecce ‹ › e i tasti ←/→ di `MonthSelector.vue`, le frecce ‹ › di `BudgetView.vue` e lo swipe sul riquadro principale, gestito in `DashboardView.vue`. Al mese di oggi porta il pulsante "Oggi" di `MonthSelector`.
   - `useDirty.ts`: dice se i campi di un modulo sono cambiati dall'apertura (`dirty`, azzerato da `reset()` dopo aver riempito i campi). Lo usano i quattro moduli per passare `dirty` a `BaseModal`.
   - `useConfirmDelete.ts`: incapsula la richiesta di conferma prima di azioni distruttive tramite dialogo modale (`ui.confirm`).
   - `usePageAction.ts`: registra in `ui` l'azione "+" contestuale della vista attiva con un token `symbol` che impedisce alla vista uscente di sovrascrivere quella entrante nei cambi rotta (`setPageAction` / `clearPageAction`).
4. **Stores (`src/stores/`):**
   Gestiscono lo stato reattivo globale tramite Pinia:
   - `finance`: gestisce `FinanceData`, anno/mese correnti selezionati, calcoli aggregati e mutazioni dati.
   - `sync`: stato del collegamento con il server di sincronizzazione, credenziali e polling.
   - `notifications`: sottoscrizioni Web Push locali e remote, pianificazione promemoria.
   - `backup`: monitoraggio dell'età dell'ultimo backup esportato e promemoria periodico.
   - `auth`: blocco locale opzionale dell'app (`useAuthStore` in [`src/stores/auth.ts`](../../src/stores/auth.ts)), auto-lock, limite 5 tentativi PIN, coda navigazione `POCKETLY_NAVIGATE` e gestione wrapper at-rest.
   - `ui`: messaggi toast temporanei (errori e messaggi con pulsanti 10 secondi, fermi mentre ci si sta sopra con `holdToast`/`releaseToast`, chiudibili con `dismissToast`), apertura rapida del modulo "nuova spesa" (`quickAddOpen`), azione "+" contestuale alla vista attiva (`pageAction`, `triggerPrimaryAdd`) e dialoghi di conferma (`confirm`, con `cancelLabel` facoltativo; di serie "Annulla").
5. **Dominio (`src/domain/`):**
   Funzioni TypeScript pure senza dipendenze dalla reattività di Vue o dal DOM. Totalmente coperte da test unitari veloci.
6. **Servizi (`src/services/`):**
   Interfacce con il mondo esterno (I/O): IndexedDB (`storage.ts`), cifratura locale at-rest e primitive auth Web Crypto (`localVault.ts`, `authCrypto.ts`), crittografia backup/push (`backupCrypto.ts`, `webpushCrypto.ts`), chiamate REST (`sync/api.ts`, `notifications/api.ts`), import/export Excel (`xlsx/`, `excelImport.ts`), migrazione versioni (`migration.ts`).
7. **Utility (`src/utils/`):**
   Funzioni ausiliarie per date (`dates.ts`), formattazione valuta (`money.ts`), generazione ID unici (`id.ts`, `uuidv5.ts`), hash SHA-256 (`hash.ts`), colori di categorie, metodi e tag (`colors.ts`: tavolozza OKLCH in equilibrio, scelta della tinta più lontana, etichette sempre leggibili).

---

## 2. Reattività e Flusso Dati nello Store `finance`

Nello store [`finance.ts`](../../src/stores/finance.ts):
- I dati finanziari (`FinanceData`) sono mantenuti in un `ref<FinanceData>`.
- All'avvio dell'applicazione il mese selezionato (`selectedMonth`) viene impostato sul mese corrente di calendario (`new Date().getMonth()`), facilitando la consultazione immediata del periodo in corso senza memorizzare mesi obsoleti tra riaperture successive.
- Tutte le proprietà riassuntive (come `summary`, `forecastRows`, `monthSummaryData`, `incomesOfYear`) sono definite come `computed` e delegano direttamente a funzioni del modulo `src/domain/calculations.ts`.
- Le modifiche vengono salvate con salvataggio debounce (`scheduleSave`), che pianifica la scrittura su IndexedDB tramite l'interfaccia `DataStore` e, se la sync è attiva, invoca la sincronizzazione verso il server.
- Il metodo `flush()` permette di forzare la scrittura immediata su disco evitando che modifiche in sospeso vadano perse prima di navigazioni o chiusure.
- **Ciclo di vita, avvio condizionato e blocco locale:** `main.ts` inizializza prima `useAuthStore().init()`: finché `auth.locked === true`, `App.vue` monta esclusivamente [`LockScreen`](../../src/components/LockScreen.vue) senza caricare `FinanceData`, `AppHeader`, `BottomNav`, `BackupReminder`, `SearchModal` o `sync`/`notifications`. Eventuali messaggi `POCKETLY_NAVIGATE` da notifica push passano da `auth.handlePushNavigate` e restano in coda fino allo sblocco (`flushPendingNavigation`). Quando `auth.localLockEnabled === true`, `App.vue` rende inoltre un **Privacy Screen** opaco in `Teleport` su `body` al passaggio in background (`visibilitychange` / `pagehide`). Nello store `finance`, `init()` si esegue una volta sola (le chiamate ripetute, anche in contemporanea, aspettano lo stesso caricamento e non registrano un secondo salvataggio automatico né un secondo listener `visibilitychange`); `dispose()` salva le modifiche in attesa, ferma il salvataggio automatico, toglie il listener e rimette `ready` a `false`; `resetForLock()` chiama `dispose()` e azzera anche `data`, `loadError` e `saveError` in RAM senza toccare IndexedDB. Sulla chiamata di `auth.lock()`, lo store chiude modali/ricerca in `ui`, mette in pausa `sync` (`pauseForLock()`), ferma `notifications.cleanup()` (incluso il timer ogni 60 s) e `backup.cleanup()`, invoca `finance.resetForLock()` e infine azzera `localDataKey` con `clearLocalVaultKey()`.
- **Dati salvati che non si leggono:** se `dataStore.load()` lancia un errore (errore nel codice, dati di una versione più nuova dell'app, archivio rovinato), `init` imposta `loadError` e si ferma: niente dati di partenza, niente salvataggio (`flush()` non scrive con `loadError`) e, in `main.ts`, niente avvio di backup, sincronizzazione e promemoria. Prima l'app ripartiva vuota e salvava sopra, cancellando i dati veri. `App.vue` mostra al posto delle pagine [`LoadErrorScreen`](../../src/components/LoadErrorScreen.vue), con «Riprova» e «Scarica i dati salvati» (`readStoredDataRaw` di `storage.ts`, il JSON così com'è). Senza dati salvati l'avvio resta quello di prima: dati di serie, salvati subito.

---

## 3. Routing e Navigazione

Il router è configurato in [`src/router/index.ts`](../../src/router/index.ts):
- Modalità `createWebHistory()`.
- La vista `/` (`DashboardView`) è importata in modo sincrono per velocizzare il First Contentful Paint.
- Tutte le altre viste (`/una-tantum`, `/ricorrenti`, `/entrate`, `/budget`, `/prestiti`, `/previsioni`, `/impostazioni` con le 10 sezioni figlie `/impostazioni/:section` definite in [`settingsSections.ts`](../../src/utils/settingsSections.ts), e la vista di dettaglio `/dettaglio/:kind(categoria|metodo)/:id`) utilizzano il caricamento asincrono (dynamic `import()`) per ridurre il bundle iniziale. Le vecchie ancore dirette `/impostazioni#backup` e `/impostazioni#inserimenti-rapidi` vengono reindirizzate alle rispettive sezioni figlie; eventuali sottopercorsi non validi sotto `/impostazioni/*` tornano a `/impostazioni`.
- Eventuali rotte non corrispondenti reindirizzano a `/`.
- I tab della barra inferiore sono definiti nella costante esportata `TABS`, utilizzata dal componente [`BottomNav.vue`](../../src/components/BottomNav.vue).
- **Routing gerarchico, `meta.navParent` e `meta.hideYear`:**
  Le viste di secondo livello o di approfondimento non possiedono una tab autonoma nella barra di navigazione. Per rendere evidente il contesto di appartenenza, definiscono nei metadati di rotta la proprietà `meta.navParent` con il nome della vista genitore (es. `/dettaglio/:kind(categoria|metodo)/:id` specifica `meta: { navParent: 'dashboard' }`; `/impostazioni/:section` specifica `meta: { navParent: 'settings', hideYear: true }`). [`BottomNav.vue`](../../src/components/BottomNav.vue) interroga `route.meta.navParent` e mantiene evidenziata la tab padre sia su dispositivi mobili (`bg-dock-pill text-accent` su iOS e PC o pillola M3 `bg-dock-pill text-ink` su Android) sia nella barra laterale desktop (`!bg-accent-soft !text-accent`). `meta.hideYear` nasconde il selettore dell'anno in [`AppHeader.vue`](../../src/components/AppHeader.vue) nelle schermate che non filtrano per anno (Impostazioni).
- **Comportamento dello scroll (`scrollBehavior`):**
  Il router adotta la politica `savedPosition`, poi l'ancora (`{ el: to.hash, top }`, con `top` = altezza della barra in alto se è `sticky` + 16 px), altrimenti `{ top: 0 }`. Quando si torna indietro nella cronologia dalla schermata di dettaglio alla dashboard o da una sezione delle Impostazioni all'indice, la pagina ripristina la posizione di scorrimento esatta in cui si trovava in precedenza; con un'ancora (es. `/impostazioni/dati#backup`, usata dall'avviso del backup) scorre fino a quell'elemento; per qualsiasi altra transizione l'utente viene riposizionato in cima alla pagina.

---

## 4. Internazionalizzazione (i18n)

L'internazionalizzazione è gestita tramite `vue-i18n` in [`src/i18n/`](../../src/i18n/):
- Due lingue supportate: Italiano (`it.ts`) e Inglese (`en.ts`).
- La lingua attiva è memorizzata e recuperata con persistenza.
- Il composable `useFormat()` ([`src/i18n/index.ts`](../../src/i18n/index.ts)) fornisce helper uniformi per:
  - `t(key, params)` per traduzioni con interpolazione.
  - `money(cents)` per formattazione valuta secondo la convenzione locale (€ con separatori appropriati).
  - `amountInput(cents)` per precompilare un campo importo con il separatore decimale della lingua ("13,00", non "13.00").
  - `date(iso)` e `month(index, style?)` per la localizzazione delle date di calendario.
  - `percent(val)` per formattazione percentuale.
- **Invariante:** le chiavi in `it.ts` e `en.ts` devono sempre coincidere. Lo script di verifica `npm run docs:check` verifica automaticamente l'assenza di chiavi orfane.

---

## 5. PWA, Service Worker e Aggiornamenti

La configurazione PWA risiede in [`vite.config.ts`](../../vite.config.ts) tramite `vite-plugin-pwa`:
- Modalità: `generateSW` con Workbox.
- Nome dell'app (`APP_NAME`, anche in `__APP_NAME__`): «Pocketly», oppure «Pocketly dev» quando la build gira su Vercel dal ramo `develop` (`VERCEL_GIT_COMMIT_REF`). Finisce nel manifest (`name`, `short_name`), nel titolo della pagina e in `apple-mobile-web-app-title`, così sul telefono la versione di prova si installa accanto a quella vera con un nome diverso. Per la versione di prova si usa l'indirizzo fisso del ramo che Vercel crea gratis (`<progetto>-git-develop-<account>.vercel.app`), non quello di una singola pubblicazione, con la protezione delle anteprime spenta: altrimenti il manifest risponde con il login e Android rifiuta l'installazione.
- Pre-caching completo di asset statici, HTML, JS, CSS e font FontAwesome WOFF2.
- Service worker dedicato per notifiche push: per le notifiche Web Push su browser Chromium/Firefox in background viene registrato il push listener capace di mostrare la notifica anche quando la pagina principale è chiusa.
- Il componente [`UpdatePrompt.vue`](../../src/components/UpdatePrompt.vue) registra il service worker e decide quando cercare una versione nuova; lo stato condiviso e le regole stanno in [`useAppUpdate.ts`](../../src/composables/useAppUpdate.ts) (`updateReady`, `reloadPending`, `checkForUpdate`, `applyUpdate`, `onControllerChange`):
  - **Quando si controlla:** all'avvio, al ritorno in primo piano (`visibilitychange`, `pageshow`, `focus`: su iPhone, con l'app aperta dalla Home, il solo `visibilitychange` non sempre arriva), al ritorno della rete, ogni 15 minuti e al risveglio dalla sospensione (battito ogni 2 s: un salto oltre 5 s vuol dire processo congelato). Solo con l'app in vista e al massimo una volta al minuto per i segnali di risveglio: al PC `focus` scatta di continuo, e i timer delle schede in sottofondo rallentati sembrerebbero sempre un risveglio.
  - **Versione pronta:** `checkForUpdate` aspetta che il worker scaricato finisca l'installazione (`update()` si risolve prima) e conta come aggiornamento solo un worker in attesa con la pagina già controllata. Risponde `available`, `none`, `offline` o `error`.
  - **Ricarica:** si ricarica da sola solo la finestra che ha chiesto l'aggiornamento (`applyUpdate` → `SKIP_WAITING`). Le altre finestre, su `controllerchange`, mostrano l'avviso e aspettano il tocco, così un modulo con modifiche non salvate non si perde. Anche il ricaricamento automatico di Workbox passa da qui (`onNeedReload`).
- Nelle Impostazioni ([`SettingsView.vue`](../../src/views/SettingsView.vue), sezione Informazioni [`SettingsAboutSection.vue`](../../src/components/settings/SettingsAboutSection.vue)) la scheda «Aggiornamenti» mostra la versione con l'ora della build (`__APP_VERSION__`, `__APP_BUILT_AT__` da `vite.config.ts`, così si vede quale build gira su un telefono). La versione è automatica: le prime due cifre vengono da `package.json` e si alzano a mano per i passaggi grandi, l'ultima è il numero di commit (`git rev-list --count HEAD`, es. 0.1.315). In un clone parziale («shallow», come su Vercel) il conteggio non sarebbe giusto e la versione resta «0.1»: la build si riconosce dall'ora e offre «Verifica aggiornamenti» (se trova una versione nuova la applica subito; offline o in errore lo dice, non risponde «già aggiornata») e, come via d'uscita, «Ricarica dal server»: toglie il service worker e svuota la Cache Storage, poi ricarica; i dati in IndexedDB restano. Togliere il worker cancella anche l'iscrizione alle notifiche push del dispositivo: la rifà la sincronizzazione successiva (`runSyncPushSchedule` vede che manca), e la conferma lo dice quando le notifiche sono attive. Su iPhone la nuova iscrizione senza un tocco dell'utente è da verificare.

---

## 6. Layout, Accessibilità e Design Semantico

Lo stile globale in [`src/style.css`](../../src/style.css) è integrato con Tailwind CSS 4:
- **Aspetto per piattaforma e tema:**
  L'app segue le convenzioni del sistema su cui gira (iPhone e iPad, Android, PC) e il tema chiaro o scuro. Lo store [`appearance`](../../src/stores/appearance.ts) riconosce la piattaforma con `detectPlatform` ([`src/utils/platform.ts`](../../src/utils/platform.ts)) e segue `prefers-color-scheme`; dalle Impostazioni si possono fissare a mano. Il risultato va su `<html>` come `data-platform` (`ios` / `android` / `desktop`) e `data-theme` (`light` / `dark`) prima del primo disegno (in `main.ts`, prima di `mount`).
- **Cornice e colori per piattaforma:**
  Oltre allo scuro, `style.css` ha i valori dei gettoni per `html[data-platform='ios']` (grigi di sistema di Apple, fondo raggruppato `#f2f2f7` / nero) e `html[data-platform='android']` (ruoli di Material 3 ricavati dal verde di Pocketly), ciascuno con la sua variante scura. Il carattere segue la piattaforma: di sistema su iPhone, Roboto su Android, Inter sul PC, inclusi come pacchetti `@fontsource` (solo i caratteri latini) e quindi disponibili offline. Intestazione, barra in basso, titoli e selettore del mese cambiano struttura per piattaforma (`AppHeader`, `BottomNav`, `PageHeader`, `MonthSelector`); i riquadri (`card`, `panel`) prendono la forma della piattaforma da regole di `style.css` fuori dai layer (iPhone: senza bordo né ombra, angoli 14 px; Android: angoli 16 px); sotto `md` l'azione "+" sta nella barra inferiore in zona pollice su tutte le piattaforme (orb circolare su iOS, FAB squircle su Android con maggior spazio in fondo in `App.vue`, pulsante integrato su PC), mentre sopra `md` resta in `AppHeader`. Lo store `appearance` aggiorna anche `meta[name=theme-color]` con il colore del fondo, così la barra di sistema del telefono segue il tema.
- **Fogli e moduli per piattaforma:**
  Le finestre (`BaseModal`, classe `sheet`) salgono dal basso con la maniglia sul telefono. Su iPhone il foglio è grigio (al buio il grigio "elevato" `#1c1c1e`) e, se contiene un modulo (prop `formId`), la barra in alto è "Annulla · titolo · Fine": Fine è un `<button type="submit" form=…>` che invia il modulo, e i pulsanti in fondo spariscono. Su Android il foglio ha angoli di 28 px e titolo grande a sinistra, niente ✕ nei moduli, e in fondo "Annulla" di testo e "Salva" a pillola, a destra. Sul PC la finestra resta com'era. I campi cambiano forma da regole di `style.css` fuori dai layer: nei fogli (`.sheet .field`) su iPhone bianchi senza bordo, alti 44 px, e su Android a contorno, alti 56 px, con l'etichetta (`.field-label`) appoggiata sul bordo; nelle pagine su iPhone grigi senza bordo e su Android a contorno con angoli piccoli, all'altezza di sempre perché spesso stanno in riga con un pulsante.
- **Liste e pagine per piattaforma:**
  Sul telefono le righe delle liste (`EntryRow`) si aprono al tocco e si elimina dal modulo ("Elimina" in fondo, prop `deletable` dei moduli ed evento `delete` gestito dalla pagina); sul PC restano matita e cestino. Tutte le pagine tranne dashboard e dettaglio usano `PageHeader`, quindi hanno il titolo della piattaforma; il loro pulsante "Aggiungi" (`page-add`) è tenue a pillola sul telefono. Testo grigio: `ink-4` è il grigio più chiaro ammesso per il testo (4,5:1 sul bianco); `ink-5` resta per icone decorative. Il rosso del testo (`negative`) è rose 700 in chiaro, perché spesso è testo piccolo; il verde delle cifre è `accent` (`accent-icon` solo per le icone).
- **Colori di categorie, metodi e tag:**
  Le voci nuove prendono un colore da [`src/utils/colors.ts`](../../src/utils/colors.ts): 12 tinte con la stessa luminosità e la stessa intensità nello spazio OKLCH (L 0,66, C 0,13), senza rossi (il rosso vuol dire "sotto zero") e lontane dal verde delle azioni e dal blu del risultato; `pickUniqueColor` sceglie la tinta più lontana da quelle già usate e, a tavolozza finita, genera altre tinte con la stessa luminosità. "Altro" ha il grigio `OTHER_COLOR`. Le etichette (`TagBadge`, `TagInput`) usano `badgeColors`: un colore scelto a mano che non regge né il testo bianco né lo scuro si schiarisce quanto basta, tenendo la tinta, così il testo resta sopra 4,5:1. Dalle Impostazioni "Riarmonizza i colori" (`finance.harmonizeColors`, con conferma) ricolora categorie, metodi e tag in quest'ordine, ognuno con la tinta più lontana da quelle già date. Nella dashboard ricorrenti e variabili sono due toni dello stesso indaco (`recurring-dot` pieno, `variable` chiaro).
- **Gettoni di colore:**
  Nei componenti non ci sono colori fissi di Tailwind (`text-slate-700`, `bg-emerald-50`…): si scrivono gettoni con nomi di significato, definiti in `@theme inline` in [`src/style.css`](../../src/style.css) e valorizzati dalle variabili `--pk-*`. Famiglie: `canvas` (fondo della pagina); `surface`, `surface-2`…`-4` (superfici dal bianco al grigio); `dock`, `dock-sheet`, `dock-border`, `dock-pill` (capsula flottante, pannello "Altro", bordo vetro/tonale e pillola attiva della barra inferiore); `line-soft` / `line` / `line-strong`; `ink-strong`, `ink`, `ink-2`…`ink-6` (testo dal più scuro al più chiaro); `on-color` (testo e icone sopra le tinte piene); `accent…` (il verde delle azioni, dal `-soft` al `-strongest`); `positive…` (il blu del risultato); `negative…` (sotto zero, errori); `caution…` (attenzione); `recurring…`, `variable`, `sync…`; `chrome…` (l'intestazione scura). Per ora ogni tonalità usata ha il suo gettone, con lo stesso valore dei colori di prima; le regole `html[data-platform=…]` e `html[data-theme=dark]` cambiano solo i valori. I fondi pieni con testo bianco sopra (pulsanti, toast d'errore, barre) usano gettoni separati `…-fill` (`accent-fill`, `negative-fill`, `recurring-fill`, `caution-fill`…), perché nello scuro il testo colorato si schiarisce mentre il fondo di un pulsante deve restare abbastanza scuro da reggere il bianco. Lo scuro è il blocco `:root[data-theme='dark']` in `style.css`: testi e linee chiari su grigio-blu scuro, tinte tenui come trasparenze della tinta piena; lo store `appearance` imposta anche `color-scheme`, così campi data, menu e barre di scorrimento seguono il tema. Un componente nuovo usa solo i gettoni; i neri trasparenti degli sfondi dietro le finestre (`bg-black/60`) restano tali in ogni tema.
- **Scroll Padding e Safe Area:**
  L'intestazione in alto ([`AppHeader.vue`](../../src/components/AppHeader.vue)) e la barra di navigazione inferiore ([`BottomNav.vue`](../../src/components/BottomNav.vue)) sono ancorate fisse. Per impedire che la tastiera virtuale o la navigazione con tasti freccia copra l'elemento su cui è posizionato il focus, `src/style.css` definisce:
  ```css
  scroll-padding-top: calc(5rem + env(safe-area-inset-top));
  scroll-padding-bottom: calc(6rem + env(safe-area-inset-bottom));
  ```
  (portato a `calc(9.5rem + env(safe-area-inset-bottom))` su Android sotto `48rem` per il FAB flottante). Su schermi desktop (`min-width: 48rem`) il padding inferiore viene ridotto automaticamente a `1rem`.

### Convenzione Cromatica Semantica (Uso del Rosso)

Nel design visivo di Pocketly, il colore rosso (`text-negative`) adotta un principio di massima parsimonia: **ha un unico significato ed è riservato esclusivamente a valori contabili negativi / sotto zero** (deficit contabile effettivo o previsto).
- **Neutralità per spese ordinarie e zeri:** Le uscite contabili ([`BalancePanel.vue`](../../src/components/BalancePanel.vue), [`BreakdownDetailView.vue`](../../src/views/BreakdownDetailView.vue)) e gli importi pari a zero sono visualizzati in colore neutro (`text-ink`), evitando falsi allarmismi per le normali spese contabili.
- **Entrate condizionate:** Le entrate compaiono in verde (`text-accent`) solo quando l'importo è strettamente positivo (`> 0`); se l'importo è nullo, rimane in colore neutro (`text-ink`).
- **Cifra grande del riquadro principale:** In [`BalancePanel.vue`](../../src/components/BalancePanel.vue) la cifra grande (il previsto a fine periodo, o il risultato finale per un periodo passato) usa `signColor`: blu (`text-positive`) se `>= 0`, rosso (`text-negative`) se `< 0`. Fa eccezione la cifra positiva solo grazie alle entrate stimate (`estimateDecisive` in [`DashboardView.vue`](../../src/views/DashboardView.vue), passato come `main.neutral`): resta neutra (`text-ink`), perché il blu non deve promettere "va bene" su soldi non ancora arrivati. Sotto di essa compare allora il conto senza stima (`main.withoutEstimate`), con lo stesso `signColor` (rosso quando va sotto zero): il nero si spiega con il numero, non con una legenda. Il risultato fino a oggi, sotto la cifra, è sempre neutro. Per un mese passato, oltre al colore, una frase confronta il risultato con la media dei mesi precedenti dell'anno (`balanceVsAverage`, con i salvadanai tolti da tutte e due le parti). La cifra toglie quanto è andato nei salvadanai nel periodo (`PKT-19`), e la riga dei salvadanai sotto di essa (`main.savings`) lo dice in grigio neutro, con il collegamento a Budget → Salvadanai.
- **Scadenze ravvicinate in ambra:** Nei prossimi addebiti ([`DashboardView.vue`](../../src/views/DashboardView.vue)), le scadenze imminenti (`daysLeft <= 3`) mantengono l'importo in grigio neutro (`text-ink-2`) e spostano l'evidenziazione visiva sull'elemento temporale ("quando"), evidenziato in ambra caldo (`text-caution font-medium`). In questo modo, l'eventuale comparsa del colore rosso cattura immediatamente l'attenzione perché indica un reale disavanzo senza copertura.

### Accessibilità e Navigazione da Tastiera

- **Focus programmatico e annunci contestuali:**
  Nella vista di approfondimento [`BreakdownDetailView.vue`](../../src/views/BreakdownDetailView.vue), il caricamento aggiorna dinamicamente `document.title` (`"{name} · Pocketly"`) e trasferisce programmaticamente il focus al titolo `h2` (`tabindex="-1"`, con contorno visivo pulito `focus:outline-none`). In questo modo chi utilizza screen reader o naviga via tastiera recepisce all'istante il cambio di contesto senza dover riattraversare la barra superiore o i controlli globali. Al disallestimento (`onBeforeUnmount`), il titolo precedente viene ripristinato.
- **Ritorno dal dettaglio:**
  "Torna alla dashboard" in `BreakdownDetailView.vue` è un `<a href="/">` normale, non un `RouterLink` (che navigherebbe da solo prima del gestore `back`). Con Ctrl/Cmd/Maiusc/Alt o il tasto centrale il clic resta al browser (es. nuova scheda). Altrimenti, se `router.options.history.state.back === '/'` invoca `router.back()`, così `scrollBehavior` ripristina la posizione di scorrimento; aprendo la pagina direttamente (bookmark, ricaricamento) usa `router.push('/')`. Tornata indietro, `DashboardView.vue` legge in `onMounted` `router.options.history.state.forward` e rimette il focus sulla riga della ripartizione da cui si era entrati.
- **Navigazione mese globale e compatibilità con tasti modificatori:**
  I listener per i tasti `ArrowLeft` e `ArrowRight` sono centralizzati in [`MonthSelector.vue`](../../src/components/MonthSelector.vue) a livello di documento, consentendo lo scorrimento dei mesi da tastiera in qualsiasi schermata che includa il componente (dashboard, dettaglio analitico, spese una tantum). L'ascoltatore ignora difensivamente gli eventi se il focus è su controlli di testo (`input`, `select`, `textarea`, `contenteditable`) o quando è aperta una finestra modale (`[aria-modal="true"]` nel documento). Inoltre, se l'utente preme combinazioni con modificatori (`Alt`, `Ctrl`, `Meta`, `Shift`), l'evento non viene intercettato: ciò garantisce la piena operatività delle scorciatoie native del browser come `Alt+ArrowLeft` (ritorno cronologico indietro) ed evita interferenze con le funzioni di sistema operativo o accessibilità.
- **Preservazione del focus e feedback ARIA nel selettore mese:**
  In [`MonthSelector.vue`](../../src/components/MonthSelector.vue), il pulsante rapido "Oggi" trasferisce programmaticamente il focus al menu a tendina `<select>` (`select.value?.focus()`) prima di nascondersi, evitando che il focus rimanga orfano nel DOM. Similmente, quando l'avanzamento o il retrocesso tramite le frecce passo-passo (‹ e ›) disabilita il pulsante per aver raggiunto il limite cronologico degli anni censiti, il focus passa automaticamente al `<select>`. Inoltre, le frecce adattano dinamicamente `aria-label` e `title` ("Vai a {month}" quando si proviene da "Tutto l'anno", "Mese precedente/successivo: {month}" all'interno dei mesi).
- **Supporto touch, chiusura dialoghi e aree minime:**
  I pulsanti interattivi e le righe cliccabili (come le ripartizioni [`BreakdownList.vue`](../../src/components/BreakdownList.vue) con prop `linked`) mantengono un'area minima di tocco di 40px/44px. Gli annunci vocali (`aria-live="polite"`) informano gli utenti di lettori di schermo sui cambi di periodo. Il menu compatto "Altro" ([`BottomNav.vue`](../../src/components/BottomNav.vue)) è un dialogo modale (`role="dialog"`, `aria-modal="true"`) che sposta il focus al suo interno all'apertura, trattiene il Tab, si chiude con `Escape` o tocco sullo sfondo e riporta il focus sul pulsante "Altro" alla chiusura (senza sottrarlo alla nuova vista o a `SearchModal` durante la navigazione).
- **Finestre modali ([`BaseModal.vue`](../../src/components/BaseModal.vue), [`modalViewport.ts`](../../src/utils/modalViewport.ts)):**
  All'apertura il focus va sul titolo della finestra (il lettore di schermo annuncia dove si è e sul telefono non si apre la tastiera), oppure sul campo indicato da `initialFocus` (l'importo di una spesa, entrata o ricorrente nuova, per registrare al volo), sempre con `preventScroll: true`; alla chiusura torna sull'elemento che l'ha aperta, se esiste ancora. Finché una finestra è aperta `#app` è `inert` (le finestre sono in `Teleport` sul `body`) e lo scroll della pagina sottostante è bloccato con `createBackgroundScrollLock` (`html` + `body` `position: fixed`, compatibile con iOS WebKit e modali sovrapposte). L'overlay segue `window.visualViewport` (`readVisualViewportBox`, azzerando eventuali derive di `offsetTop`) quando la tastiera virtuale riduce lo spazio visibile; il foglio tiene fissa l'intestazione e limita lo scorrimento del corpo al solo asse verticale (`overflow-x-hidden`, `touch-manipulation`, `shouldPreventModalTouchMove`, `refreshHorizontalScrollers`, `createHorizontalDragFallback`), impedendo su iPhone trascinamenti 2D e rimbalzi del viewport mentre mantiene scorrevoli fin dalla prima apertura con tastiera le righe orizzontali interne come i «Frequenti». Le finestre aperte formano una pila a livello di modulo: ognuna riceve uno `z-index` crescente (una conferma sta sopra il modulo) e solo quella in cima risponde a `Escape` e al Tab, che gira dentro la finestra. Con la prop `dirty` (da `useDirty`), chiudere con `Escape`, ✕ o clic sullo sfondo chiede prima "Scartare le modifiche?" via `ui.confirm` (con `cancelLabel` "Continua a modificare"); il pulsante "Annulla" del modulo (`SubmitButton` con `cancelLabel`, o quello nella barra del foglio su iPhone) chiude subito.
