---
source-files:
  - server/main.py
  - server/db.py
  - server/auth.py
  - server/cli.py
  - server/webpush.py
  - src/stores/auth.ts
  - src/stores/sync.ts
  - src/stores/notifications.ts
  - src/services/auth/api.ts
  - src/services/authCrypto.ts
  - src/services/notifications/api.ts
  - src/services/sync/api.ts
  - src/services/http.ts
  - src/components/SyncSettings.vue
  - src/components/settings/AccountAuthPanel.vue
  - src/components/settings/AccountManageSection.vue
  - src/components/settings/VaultSharingSection.vue
verified: 2026-12-23
---

# Guida: Configurazione e Collaudo di Sync, Account e Notifiche

Questa guida fornisce istruzioni operative per configurare, testare ed effettuare il debug del server Pocketly (SQLite WAL), degli account Zero-Knowledge, della condivisione multi-vault e delle notifiche Web Push.

---

## 1. Avvio dell'Ambiente di Test Completo

Per collaudare sync multi-utente e push in locale servono due processi concorrenti:

### Terminale 1: Server Python Backend
```bash
# Cartella dati SQLite WAL (il default è /var/lib/pocketly)
export POCKETLY_DATA_DIR=./test-data
# Segreto firma Access Token (almeno 32 caratteri). Serve al primo avvio su una cartella dati senza utenti, se non c'è
# POCKETLY_SYNC_KEY: altrimenti il server non parte. Con utenti già registrati si può omettere (ne usa uno in pocketly.db)
export POCKETLY_TOKEN_SECRET="SEGRETO_TOKEN_DI_TEST_ALMENO_32_CARATTERI"
# Facoltativo per simulare migrazione da sync legacy (solo finché il DB non ha utenti)
# export POCKETLY_SYNC_KEY="MIA_CHIAVE_LUNGA_ALMENO_32_CARATTERI_12345"
# Porta: 8787 (allineata al proxy Vite; POCKETLY_PORT per cambiarla)
python3 -m server.main      # su Windows: py -3 -m server.main
```
Su Windows (PowerShell) le variabili si impostano con `$env:NOME = "valore"`. Se non esiste ancora alcun utente, prima del primo accesso crea un invito amministratore monouso da un altro terminale (usando la stessa `POCKETLY_DATA_DIR`):
```bash
python3 -m server.cli --data-dir ./test-data --create-invite --admin
```

### Terminale 2: Frontend Vite Dev Server
```bash
npm run dev
```
Vite instrada automaticamente le richieste `/api/*` verso `http://127.0.0.1:8787` grazie alla configurazione di proxy in `vite.config.ts` (rimuovendo l'attributo `; Secure` dai cookie su `http://localhost` in sviluppo).

---

## 2. Configurazione Account, Sync Multi-Dispositivo e Condivisione Multi-Vault

1. Apri il browser all'indirizzo `http://localhost:5173`.
2. Vai su **Impostazioni → Sincronizzazione** (`/impostazioni/sincronizzazione`):
   - **Registrazione (2 step):** inserisci il codice invito monouso, poi scegli `username` e una **Master Password ≥ 12 caratteri** con sufficiente varietà.
   - Al termine compare la **Recovery Key** (`PKLY-...`): salvala (copia, download `.txt` o stampa `@media print`) prima di confermare.
   - Se stai migrando da una precedente configurazione con `POCKETLY_SYNC_KEY`, completa il banner guidato di migrazione: al primo account registrato gli endpoint legacy vengono dismessi (`410 Gone`).
3. **Secondo dispositivo (o finestra anonima):**
   - Accedi con `username` e Master Password su `http://localhost:5173`.
   - Se entrambi i lati hanno già movimenti, scegli se iniziare dai dati del server o del dispositivo; le aggiunte e modifiche successive si uniscono automaticamente (merge a 3 vie).
4. **Condivisione coppia/famiglia e Multi-Vault (`/impostazioni/sicurezza`):**
   - Genera un nuovo invito utente (ruolo `Membro`) dal pannello *Amministrazione server* in [AccountManageSection.vue](../../src/components/settings/AccountManageSection.vue), e registra il secondo account su un altro profilo/finestra anonima.
   - In [VaultSharingSection.vue](../../src/components/settings/VaultSharingSection.vue) crea un **archivio condiviso** (es. *Casa*), inserisci lo username del collaboratore, clicca **Verifica chiave** per controllare insieme il **Safety Fingerprint** (`XXXX-XXXX-XXXX-XXXX`) e invia l'invito.
   - Dal secondo account controlla ed **accetta** l'invito ricevuto; quando un utente partecipa a **≥ 2 archivi**, compare il selettore compatto in [AppHeader.vue](../../src/components/AppHeader.vue) per passare tra archivi con dati, sync e notifiche completamente separati.
   - Rimuovendo un collaboratore, il proprietario ruota la chiave dell'archivio (`key_version + 1`): l'utente rimosso perde immediatamente accesso (`403`) e non può decifrare gli snapshot successivi. I dati sul server vengono ricifrati nella stessa operazione; gli altri membri, se la pagina è stata ricaricata, reinseriscono la Master Password. Su un dispositivo che non ha mai verificato le impronte di chi resta, l'app chiede di confermarle.

---

## 3. Configurazione e Collaudo Notifiche Web Push

Pocketly supporta due modalità di notifica:
1. **Notifiche locali in-app:** scattano quando l'app è aperta o in primo piano all'orario prefissato.
2. **Web Push remote:** scattano anche a browser chiuso / smartphone in standby, grazie al worker server che invia la notifica al gateway push (Google FCM, Apple Push, Mozilla Autopush).

### Procedura di Attivazione e Test:
1. In **Impostazioni → Notifiche**:
   - Clicca su **Abilita notifiche**: accetta la richiesta permessi del browser.
   - Se l'account/sync è collegato, l'app contatta `GET /api/vaults/{vaultId}/push/config` per recuperare la chiave pubblica VAPID del server.
   - Registra la sottoscrizione Web Push del browser chiamando `PUT /api/vaults/{vaultId}/push/subscription` (`notifications.discreet` consente inoltre di nascondere importi e descrizioni).
2. Clicca sul pulsante **Invia notifica di prova**:
   - Il client invia una notifica test a `/api/vaults/{vaultId}/push/test`.
   - Il server invia il push al gateway del browser (`notifications-shown:<vaultId>` in `public/push-worker.js` isola lo stato per archivio).
   - Se il servizio push rifiuta l'invio, `/push/test` risponde comunque `200` con `{"status": <codice>, "reason": "...", "service": "<host>"}` e l'app mostra la causa tradotta per 10 secondi.

---

## 4. Risoluzione Problemi Comuni (Troubleshooting)

| Sintomo | Causa Probabile | Soluzione |
|---|---|---|
| `HttpAuthError (401)` / sessione scaduta | Access token assente o sessione revocata da altro dispositivo | Effettua di nuovo l'accesso in `/impostazioni/sincronizzazione`; in dev HTTP verifica che il proxy Vite rimuova `; Secure` su `localhost` |
| `410 Gone` (`legacyRetired`) | Il server è passato in modalità account dopo il primo utente registrato | Completa la migrazione accedendo o registrando un account in `/impostazioni/sincronizzazione` |
| `HttpBlockedError (429)` | 10 tentativi falliti (`IP` o `username`) negli ultimi 15 minuti | Attendi che i tentativi falliti escano dalla finestra di 15 minuti (`FAILURE_WINDOW_SECONDS`) |
| `409 key_version_mismatch` | Un altro dispositivo non ha ancora scaricato la nuova `vaultDEK` dopo una rimozione membro | Esegui un refresh vault o ricarica la sessione: `useSyncStore` aggiorna automaticamente la chiave se il membro è ancora autorizzato |
| Errore registrazione Web Push | Il browser richiede HTTPS per il PushManager | Su `localhost` HTTP è consentito; su IP locale Wi-Fi (es. `192.168.1.X`) usa HTTPS con certificato valido (`deploy/proxmox/make-cert.sh`) |
| Gateway Push risponde `410 Gone` | La sottoscrizione del browser è scaduta o revocata | Disabilita e riabilita le notifiche dalle impostazioni dell'app per generare un nuovo token |
| Nessun addebito programmato | Data di scadenza oltre i 60 giorni | L'orizzonte di pianificazione push è di 60 giorni (`calculateUpcomingReminders`) |
| Push Apple non arrivano (403 BadJwtToken) | Mittente VAPID mancante o con host non pubblico | Imposta `POCKETLY_VAPID_SUBJECT=mailto:tuo.indirizzo@esempio.it` (dominio pubblico valido) in `/etc/pocketly/sync.env` e riavvia il server |
| Stato sync `outdated` | Dati sul server salvati da una versione più nuova dell'app | Aggiorna l'app client: versioni precedenti rifiutano dati più recenti per evitare cancellazioni accidentali |
