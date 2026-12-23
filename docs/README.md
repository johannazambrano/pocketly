---
source-files: []
verified: 2026-12-23
---

# Indice della Documentazione di Pocketly

Benvenuto nella documentazione di **Pocketly**. Questo indice è strutturato per permettere a umani e agenti IA di raggiungere qualsiasi informazione tecnica o concettuale in al massimo **due click**.

---

## 🧭 Percorsi Rapidi: "Cosa vuoi fare?"

| Esigenza / Domanda | Documento Consigliato |
|---|---|
| **Sono un agente IA** e devo svolgere un task | [AGENTS.md](../AGENTS.md) |
| Voglio una **panoramica ad alto livello** dell'app e dei suoi scopi | [Panoramica Generale](panoramica.md) |
| Cerco un file o voglio sapere **chi fa cosa** nel codice | [Mappa del Codice](riferimento/mappa-codice.md) |
| Devo capire come sono strutturati i **tipi e i dati finanziari** | [Modello Dati](riferimento/modello-dati.md) |
| Devo verificare o modificare formule matematiche e **logiche di calcolo** | [Logica di Dominio](riferimento/domain.md) |
| Voglio capire come funzionano **componenti Vue e schermate** | [Componenti e Viste](riferimento/componenti-e-viste.md) |
| Devo comprendere l'architettura **frontend** (Pinia, Vue Router, PWA) | [Architettura Frontend](architettura/frontend.md) |
| Devo capire come funziona la **sync cifrata** e il merge a 3 vie | [Dati e Sincronizzazione](architettura/dati-e-sincronizzazione.md) |
| Devo comprendere il **server Python** e le notifiche Web Push | [Architettura Backend](architettura/backend.md) |
| Voglio valutare la **scalabilità** dell'app e il piano evolutivo | [Analisi e Progetto di Scalabilità](architettura/scalabilita.md) |
| Voglio consultare il progetto di **autenticazione, blocco locale e multi-utente** | [Progetto Autenticazione](architettura/autenticazione.md) |
| Voglio consultare il piano per la **beta pubblica** (registrazione aperta, SMTP, dominio HTTPS, eliminazione account) | [Progetto Beta Pubblica](architettura/beta-pubblica.md) |
| Voglio consultare il progetto e piano della **sezione Patrimonio** | [Progetto Sezione Patrimonio](architettura/patrimonio.md) |
| Voglio consultare l'analisi su **struttura, modularità e manutenibilità** | [Analisi e Piano di Miglioramento Strutturale](architettura/struttura-e-manutenibilita.md) |
| Voglio consultare il progetto di **interazione nativa PWA, long press e animazioni OS** | [Progetto Interazione Nativa PWA](architettura/interazione-nativa-pwa.md) |
| Voglio **aggiungere una nuova schermata/vista** | [Guida: Aggiungere una Vista](guide/aggiungere-una-vista.md) |
| Voglio **aggiungere un nuovo campo** a una transazione o modello | [Guida: Aggiungere un Campo ai Dati](guide/aggiungere-un-campo-ai-dati.md) |
| Voglio eseguire i **test** o preparare una nuova build | [Guida: Test e Release](guide/test-e-release.md) |
| Voglio eseguire i **test manuali utente (UAT)** prima di un rilascio | [Guida: Test Utente (UAT)](guide/test-utente.md) |
| Voglio vedere **cosa c'è da fare** o prendere in carico un task | [Backlog del Progetto](backlog.md) |
| Voglio verificare i **limiti o bug noti** dell'applicazione | [Stato e Difetti Noti](known-issues.md) |
| Voglio **rilasciare in produzione la modalità account** | [Runbook: rilascio account](runbooks/rilascio-account.md) |
| Voglio configurare il **deploy su Proxmox LXC con Nginx** | [Deploy Proxmox](architettura/deploy.md) |
| Voglio sapere cosa protegge l'app e cosa resta da fare sulla **sicurezza** | [Analisi di Sicurezza](architettura/sicurezza.md) |

---

## 📂 Struttura dell'Albero della Documentazione

```
docs/
├── README.md                          <-- Questo indice
├── panoramica.md                      <-- Visione d'insieme e flussi utente ad alto livello
├── NOTIFICHE.md                       <-- Guida completa notifiche locali e push
├── IMPORTA_DA_EXCEL.md                <-- Istruzioni migrazione dati da fogli Excel
├── backlog.md                         <-- Attività da fare, priorità e assegnatari (umani + IA)
├── known-issues.md                    <-- Registro difetti aperti verificati sul codice
├── architettura/
│   ├── frontend.md                    <-- Strati Vue 3, Pinia, routing, i18n, PWA
│   ├── dati-e-sincronizzazione.md     <-- DataStore, crittografia E2E, 3-way merge
│   ├── backend.md                     <-- Server Python (zero-deps), API REST, VAPID
│   ├── scalabilita.md                 <-- Analisi limiti e progetto evolutivo (PKT-13)
│   ├── autenticazione.md              <-- Progetto e piano autenticazione Zero-Knowledge (PKT-12)
│   ├── beta-pubblica.md               <-- Progetto e piano beta pubblica, SMTP e dominio HTTPS (PKT-29)
│   ├── patrimonio.md                  <-- Progetto e piano implementativo Patrimonio (PKT-22)
│   ├── sicurezza.md                   <-- Analisi di sicurezza e correzioni (PKT-14)
│   ├── struttura-e-manutenibilita.md  <-- Analisi struttura e piano refactoring (PKT-15)
│   ├── interazione-nativa-pwa.md      <-- Progetto interazione nativa, long press e animazioni OS (PKT-28)
│   └── deploy.md                      <-- Proxmox LXC, systemd, Nginx, proxy Vite
├── riferimento/
│   ├── mappa-codice.md                <-- Tabella file -> responsabilità -> test
│   ├── modello-dati.md                <-- Tipi TS, centesimi, migrazione schemi
│   ├── domain.md                      <-- Funzioni pure di calcolo contabile
│   └── componenti-e-viste.md          <-- Dettaglio delle 9 viste e 42 componenti
├── guide/
│   ├── aggiungere-una-vista.md        <-- Step-by-step per nuove viste
│   ├── aggiungere-un-campo-ai-dati.md <-- Step-by-step modello + migrazione + merge
│   ├── sync-e-notifiche.md            <-- Setup e collaudo sync e Web Push
│   ├── test-e-release.md              <-- Guida esecuzione test e build
│   └── test-utente.md                 <-- Checklist test manuali utente (UAT) pre-rilascio
├── runbooks/
│   └── rilascio-account.md            <-- Aggiornamento di produzione a account e SQLite, con ritorno indietro
└── archivio/
    ├── README.md                      <-- Indice documenti storici archiviati
    ├── PANORAMICA.md                  <-- Vecchia panoramica iniziale
    ├── riepilogo-notifiche.md         <-- Revisione storica notifiche
    └── consistency_analysis_and_remediation_plan.md <-- Piano di analisi precedente
```

---

## 🏷️ Convenzione Front-matter

Tutti i documenti tecnici in `docs/` adottano uno standard front-matter YAML:
```yaml
---
source-files:
  - src/path/al/file.ts
verified: YYYY-MM-DD
---
```
Quando un agente o uno sviluppatore modifica un file del codice sorgente, deve aggiornare i file di documentazione correlati e la data `verified`.
