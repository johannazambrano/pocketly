---
source-files:
  - src/types/models.ts
  - src/domain/merge.ts
  - src/domain/savings.ts
  - src/services/storage.ts
  - src/services/authCrypto.ts
  - src/services/localVault.ts
  - src/services/backupCrypto.ts
  - src/services/sync/api.ts
  - src/services/http.ts
  - src/utils/clone.ts
  - src/services/sync/engine.ts
  - src/services/exportData.ts
  - src/services/xlsx/writer.ts
  - src/services/xlsx/zipWriter.ts
  - src/stores/finance.ts
  - src/stores/sync.ts
  - src/stores/backup.ts
verified: 2026-12-21
---

# Architettura Dati e Sincronizzazione

Questo documento descrive in dettaglio la modellazione dei dati, la persistenza locale, il protocollo di sincronizzazione e l'algoritmo di merge a 3 vie di Pocketly.

---

## 1. Modello Dati e Persistenza Locale

Tutti i dati dell'applicazione sono raggruppati nell'interfaccia [`FinanceData`](../../src/types/models.ts) (formato 3):

- `schemaVersion`: numero intero di versione del formato (attualmente `3`, `CURRENT_SCHEMA_VERSION`). L'app legge anche il formato `2` e lo riscrive come `3`.
- `categories`: lista di entità `Tag { id, name, color }`.
- `paymentMethods`: lista di entità `Tag { id, name, color }`.
- `tags`: lista di entità `Tag { id, name, color }`.
- `oneTimeExpenses`: lista di [`OneTimeExpense`](../../src/types/models.ts).
- `recurringExpenses`: lista di [`RecurringExpense`](../../src/types/models.ts).
- `incomes`: lista di [`Income`](../../src/types/models.ts).
- `loans`: lista di [`Loan`](../../src/types/models.ts) con i rispettivi [`Repayment`](../../src/types/models.ts).
- `simulations`: lista di [`Simulation`](../../src/types/models.ts).
- `forecast`: configurazione [`ForecastSettings`](../../src/types/models.ts).
- `budget`: impostazioni limiti [`BudgetSettings`](../../src/types/models.ts).
- `savingsGoals`: lista di [`SavingsGoal`](../../src/types/models.ts) per salvadanai e pianificazione obiettivi.
- `savingsMovements`: lista di [`SavingsMovement`](../../src/types/models.ts), versamenti e prelievi dei salvadanai. L'importo accantonato è la loro somma: ogni movimento è una voce a sé, così versamenti fatti su due dispositivi prima di sincronizzare non si sovrascrivono.

### Persistenza IndexedDB
La persistenza avviene tramite il modulo [`src/services/storage.ts`](../../src/services/storage.ts):
- L'interfaccia `DataStore` espone `load(vaultId?)` e `save(data: FinanceData, vaultId?)`.
- L'implementazione predefinita `deviceDataStore` salva i dati JSON in IndexedDB tramite `idb-keyval` sotto la chiave namespaced `financeDataKey(vaultId)` (`'finance-data'` in locale/default oppure `'finance-data:<vaultId>'` in multi-vault). `migrateDefaultDataToVault(personalVaultId)` migra una sola volta i dati preesistenti di `'finance-data'` verso il vault personale lasciando intatta la chiave originale; un nuovo vault condiviso parte sempre pulito senza copiare i dati personali. Se la chiave è vuota in modalità locale, `load()` prova a recuperare i dati del vecchio prototipo da `localStorage` (`LEGACY_LOCALSTORAGE_KEYS`). Se i dati ci sono ma `parseBackup` non li legge, `load()` lancia l'errore e lo store non scrive niente sopra (`finance.loadError`, vedi [frontend.md](./frontend.md)); `readStoredDataRaw()` li restituisce così come sono per scaricarli.
- **Passaggio all'archivio personale:** `finance.init` con `adoptDefaultData` copia `'finance-data'` in `'finance-data:<vaultId>'` (`migrateDefaultDataToVault`, l'originale resta) **prima** di caricare, sia da `switchVault` sia da `startUnlockedSession`: una registrazione interrotta prima della conferma della Recovery Key non lascia l'archivio vuoto. Se la copia fallisce si mostra `LoadErrorScreen` senza creare dati.
- **Chiave del vault ruotata:** la `PUT` respinta con `key_version_mismatch` (`createVaultSyncApi`) e uno snapshot con `keyVersion` più alta di quella in uso (`syncOnce`) danno lo stesso errore. `stores/sync.ts` riapre l'elenco dei vault e ritenta; se la nuova `vaultDEK` non si apre (Master Password non in RAM) il problema è `keyRotated` e la vecchia DEK viene scartata.
- **Cifratura opzionale at-rest (`src/services/localVault.ts`, `src/services/authCrypto.ts`):** quando in RAM è impostata una chiave locale (`setLocalVaultKey`, derivata o sbloccata con `authCrypto`), `deviceDataStore` cifra trasparentemente ogni archivio in `EncryptedLocalRecord` (`AES-256-GCM`, `AAD = financeDataAad(vaultId)`) e `useSyncStore` cifra in `EncryptedSyncConfigRecord` la configurazione (`syncConfigKey(vaultId)`, `AAD = syncConfigAad(vaultId)`), lasciando fuori solo i riferimenti non sensibili (`key` / `vaultDek`). Se un record è cifrato ma la chiave non è in RAM, `deviceDataStore.load()` solleva `LocalVaultLockedError` senza toccare IndexedDB; se il record è corrotto solleva `LocalVaultDecryptError` o `LocalVaultFormatError`, lasciando intatto `readStoredDataRaw()`; `NewerFormatError` viene preservata anche attraverso il record cifrato. `migrateLocalStorageToEncrypted` e `migrateLocalStorageToPlaintext` convertono atomicamente (con `setMany`) tutte le chiavi `finance-data*` e `sync-config*` esistenti. `useSyncStore` espone inoltre `pauseForLock()` per fermare listener, intervallo, watcher e azzerare `serverKey` e `SyncState.base` in RAM senza cancellare IndexedDB, ed è riutilizzato al cambio archivio (`switchVault`) e in uscita account (`leaveAccountSession`). Un contatore `scopeEpoch` combinato con `shouldAbort` / `SyncAbortedError` (`src/services/sync/engine.ts`) e `waitForIdle()` impedisce a una sincronizzazione già in volo di scrivere dati o configurazione del vecchio archivio su quello nuovo o di sovrascrivere la rimozione eseguita da `disconnect()`.
- Gli store per preferenze locali del dispositivo utilizzano chiavi separate (namespaced per `vaultId` quando attivo) su `idb-keyval`: `syncConfigKey(vaultId)` (`stores/sync.ts`), `notificationConfigKey(vaultId)` e `notificationShownKey(vaultId)` (`stores/notifications.ts`), `backupMetaKey(vaultId)` (`stores/backup.ts`). In questo modo la configurazione del dispositivo e lo stato di più archivi restano isolati.
- Prima di ogni scrittura in IndexedDB i dati passano da `clonePlain` ([`src/utils/clone.ts`](../../src/utils/clone.ts)), che toglie i proxy reattivi di Vue.

---

## 2. Crittografia Zero-Knowledge

La sincronizzazione di Pocketly è **Zero-Knowledge**: il server non ha modo di conoscere il contenuto del database finanziario.

1. **Derivazione della chiave:**
   A partire dalla password di cifratura immessa dall'utente (almeno 8 caratteri, `MIN_PASSWORD_LENGTH`), il client deriva con PBKDF2-SHA-256 (600.000 iterazioni) una `CryptoKey` AES-GCM non estraibile (`deriveBackupKey` in `src/services/backupCrypto.ts`); la password non viene salvata. La chiave di accesso al server (almeno 32 caratteri) è un'altra cosa: serve solo come `Authorization: Bearer` e non cifra nulla.
2. **Cifratura del payload:**
   Ogni pacchetto inviato al server ha la struttura `EncryptedBackup` definita in `src/services/backupCrypto.ts`:
   ```ts
   export interface EncryptedBackup {
     format: 'pocketly-encrypted-backup'
     version: 1
     kdf: 'PBKDF2-SHA256'
     iterations: number // Predefinito 600.000 (accettati 100.000..5.000.000)
     salt: string       // Base64 (16 byte casuali)
     iv: string         // Base64 (12 byte casuali AES-GCM)
     data: string       // Payload cifrato in base64 con tag di autenticazione in coda
   }
   ```
   Il payload JSON di `FinanceData` viene codificato in UTF-8 e cifrato con AES-GCM 256-bit usando un IV (vettore di inizializzazione) casuale generato per ciascuna trasmissione e Additional Authenticated Data (`AAD = "pocketly-encrypted-backup:1"`).

3. **Envelope Encryption (`EncryptedBackupV2` con `vaultDEK`):**
   Nella sincronizzazione per account (`/api/vaults/{vaultId}/sync`), il payload usa `EncryptedBackupV2` (`version: 2`) cifrato con la `vaultDEK` dell'archivio (`encryptWithVaultDek` / `decryptWithVaultDek`), con `AAD = "pocketly-vault:<vaultId>:v2"`, `keyVersion` e compressione `gzip` opzionale tramite `CompressionStream` (con fallback automatico se non disponibile). I backup manuali v1 (`MIN_PASSWORD_LENGTH = 8`) restano pienamente compatibili.

---

## 3. Protocollo di Sincronizzazione

Il client comunica con il backend tramite `/api/vaults/{vaultId}/sync` (`createVaultSyncApi`, autenticazione Bearer tramite `createAuthenticatedHttpClient` con refresh trasparente su `401`) oppure, in fase transitoria legacy, tramite `/api/sync`:
- `GET`: restituisce il payload cifrato attuale e l'header HTTP `ETag` contenente la versione (`version: number`). Supporta `If-None-Match` restituendo `304 Not Modified` se il server non è cambiato.
- `PUT`: invia il nuovo payload cifrato con `{"baseVersion": n, "payload": {...}}`. Se nel frattempo un altro client ha scritto sul server (versione remota > baseVersion), il server rifiuta la richiesta con `409 Conflict`.
- Quando il server è in modalità `accounts`, gli endpoint legacy rispondono `410 Gone` (`HttpGoneError` → `problem: 'legacyRetired'`); in modalità account un `401`/`403` irrecuperabile imposta `problem: 'sessionExpired'`.

Le chiamate passano dal trasporto comune [`src/services/http.ts`](../../src/services/http.ts) (`createHttpClient` / `createAuthenticatedHttpClient`): 15 secondi al massimo, niente cache del browser, comportamento offline-first (`navigator.onLine === false` evita chiamate di rete e refresh), `401` → `HttpAuthError`, `403` → `HttpForbiddenError`, `410` → `HttpGoneError`, `429` → `HttpBlockedError`, rete assente o risposta inattesa → `HttpUnreachableError`. `stores/sync.ts` salva `syncConfigKey(vaultId)` come `LegacySyncConfigData` o `AccountSyncConfigData` (cifrato at-rest quando il blocco locale è attivo) e su `409 key_version_mismatch` aggiorna automaticamente la `vaultDEK` ruotata da `auth.refreshVaults()`.

### Fasi della Sincronizzazione (`src/services/sync/engine.ts`)

```mermaid
sequenceDiagram
    autonumber
    actor Utente as Client Locale
    participant Engine as Sync Engine
    participant Server as Server /api/sync
    
    Utente->>Engine: Modifica spesa / Sync trigger
    Engine->>Server: GET /api/sync (If-None-Match: baseVersion)
    alt Nessuna modifica remota (304)
        Engine->>Server: PUT /api/sync {baseVersion, payload: localEncrypted}
        Server-->>Engine: 200 OK (nuova version)
        Engine->>Engine: Aggiorna base = local, version++
    else Modifiche sul server (200 OK, remoteEncrypted)
        Engine->>Engine: Decifra remoteEncrypted
        Engine->>Engine: Esegui 3-way merge(base, local, remote)
        Engine->>Engine: Salva merged localmente
        Engine->>Server: PUT /api/sync {baseVersion: remoteVersion, payload: mergedEncrypted}
        Server-->>Engine: 200 OK (nuova version)
        Engine->>Engine: Aggiorna base = merged
    end
```

Se la scrittura fallisce con un conflitto (perché un altro dispositivo ha scritto nello stesso istante), l'engine ripete il ciclo di pull, merge e push fino a un massimo di 3 tentativi (`MAX_ATTEMPTS = 3`).

### Protezione Versioni Più Recenti (`NewerFormatError`)
Se i dati presenti sul server o in un file di backup importato presentano uno `schemaVersion` superiore a quello compreso dall'app in uso (`CURRENT_SCHEMA_VERSION`), il parser in [`src/services/migration.ts`](../../src/services/migration.ts) solleva l'eccezione `NewerFormatError`. Lo store `sync.ts` riconosce l'errore impostando lo stato di problema `outdated`. Il dispositivo rifiuta di toccare o salvare tali dati per evitare perdite accidentali di campi introdotti da release successive dell'applicazione.

**Quando alzare `CURRENT_SCHEMA_VERSION`.** La protezione funziona solo se il numero sale quando serve. Un'app vecchia ricostruisce i dati campo per campo (`normalizeV2`) e scarta quelli che non conosce: se poi registra una modifica, invia i dati senza quei campi e l'unione a tre vie li tratta come cancellati, sul server e su tutti gli altri dispositivi. Si alza quindi il numero ogni volta che si aggiunge un campo o un elenco che un'app precedente perderebbe. Il formato 3 (novembre 2026) è nato così: salvadanai con i movimenti, inserimenti rapidi, note e tag delle entrate. Il primo dispositivo aggiornato che sincronizza porta il server al formato 3; da lì i dispositivi non ancora aggiornati restano fermi su «da aggiornare» finché non ricaricano l'app.

---

## 4. Algoritmo di Merge a Tre Vie (`src/domain/merge.ts`)

L'algoritmo di unione implementato in [`merge.ts`](../../src/domain/merge.ts) è una funzione pura e deterministica che opera su tre elementi:
1. `base`: lo snapshot dei dati all'ultima sincronizzazione riuscita. Prima di ogni giro `syncOnce` lo fa passare da `parseBackup`, come i dati locali e quelli del server: se l'ha salvato una versione precedente dell'app gli mancherebbero i campi aggiunti dopo (es. note e tag delle entrate), ogni voce sembrerebbe cambiata su questo dispositivo e nell'unione vincerebbe sulle modifiche fatte altrove.
2. `local`: lo stato attuale sul dispositivo locale.
3. `remote`: lo stato attuale ricevuto dal server.

### Regole di Risoluzione:
- **Nessuna modifica:** se `local === base` e `remote === base`, il valore resta invariato.
- **Modifica da un solo lato:**
  - Se `local !== base` e `remote === base`, viene adottata la versione locale.
  - Se `remote !== base` e `local === base`, viene adottata la versione remota.
- **Modifica concorrente:**
  - Se sia `local` che `remote` differiscono da `base`:
    - Per campi scalari o impostazioni atomiche (`forecast`, `budget`), vince il valore locale del dispositivo che sta effettuando la sincronizzazione (`conflict(local, remote) => local`).
    - Per elenchi di entità identificate da `id` (`mergeIdList` per spese, entrate, categorie, prestiti):
      - Ciascuna entità con lo stesso `id` viene confrontata individualmente.
      - Se un elemento è stato cancellato localmente (presente in `base`, assente in `local`) e non è stato toccato da `remote`, l'elemento viene definitivamente eliminato.
      - Se un elemento è stato cancellato da una parte ma modificato dall'altra, **vince la modifica**, preservando il dato per evitare perdite accidentali.
      - Se un elemento è stato modificato in entrambi i dispositivi, vince la versione locale.
      - Gli elementi nuovi creati indipendentemente su entrambi i dispositivi vengono uniti mantenendo l'ordine del server seguito dai nuovi locali. Se però sul server l'ordine non è cambiato dalla base e su questo dispositivo sì (es. inserimenti rapidi riordinati nelle Impostazioni), vale l'ordine locale, con in fondo i nuovi arrivati dal server (`sameOrder` in `merge.ts`).

### Perché i Tombstone non sono necessari?
Nei sistemi di sincronizzazione a due vie, per distinguere un elemento "cancellato" da uno "ancora da ricevere" è necessario memorizzare un record fantasma (tombstone). In Pocketly il client memorizza sempre l'ultima **base** sincronizzata. Questo rende la tripla `(base, local, remote)` sufficiente per dedurre con certezza matematica se un'assenza è frutto di una cancellazione o di una mancata creazione, rendendo superflui i tombstone sia nel client che nel server.

---

## 5. Esportazione Tabellare (Excel .xlsx con Fogli Separati e CSV)

Il servizio [`src/services/exportData.ts`](../../src/services/exportData.ts) organizza i dati esportati esattamente come l'applicazione:
- **Spese variabili**: elenco delle uscite con date, importi, categorie, metodi, tag e note.
- **Spese ricorrenti**: elenco delle ricorrenze con frequenza, data inizio, data fine, categoria, metodo e promemoria.
- **Entrate**: elenco delle entrate con data, importo, categoria, metodo, tag e note.
- **Prestiti**: elenco dei prestiti concessi/ricevuti, importo, data, rimborsato, residuo e storico rimborsi.
- **Categorie e metodi**: elenco delle entità ausiliarie con relativi colori.

La generazione delle cartelle di lavoro Excel con più fogli avviene client-side in puro TypeScript tramite [`src/services/xlsx/writer.ts`](../../src/services/xlsx/writer.ts) e [`src/services/xlsx/zipWriter.ts`](../../src/services/xlsx/zipWriter.ts), senza alcuna libreria esterna. È inoltre supportata l'esportazione di archivi ZIP con i singoli file CSV per sezione (`exportToCsvZip`) e di file CSV dedicati a singole sezioni (`exportSectionToCsv`), sempre tramite [`src/services/exportData.ts`](../../src/services/exportData.ts).
