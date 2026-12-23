---
source-files:
  - src/main.ts
  - src/App.vue
  - src/router/index.ts
  - src/utils/settingsSections.ts
  - src/services/storage.ts
  - src/services/authCrypto.ts
  - src/services/localVault.ts
  - src/services/backupCrypto.ts
  - src/services/sync/api.ts
  - src/services/sync/engine.ts
  - src/services/notifications/api.ts
  - src/services/notifications/webpushCrypto.ts
  - src/services/auth/api.ts
  - src/stores/finance.ts
  - src/stores/sync.ts
  - src/stores/notifications.ts
  - src/stores/auth.ts
  - src/components/LockScreen.vue
  - src/components/settings/SettingsSecuritySection.vue
  - src/components/settings/AccountRecoveryKeyModal.vue
  - src/components/settings/AccountAuthPanel.vue
  - src/components/settings/AccountManageSection.vue
  - src/components/settings/VaultSharingSection.vue
  - src/components/AppHeader.vue
  - src/components/SyncSettings.vue
  - src/components/LoadErrorScreen.vue
  - src/views/SettingsView.vue
  - server/main.py
  - server/db.py
  - server/auth.py
  - server/cli.py
  - server/webpush.py
  - src/utils/base64.ts
  - src/services/http.ts
  - public/push-worker.js
  - deploy/proxmox/make-cert.sh
  - deploy/proxmox/nginx/pocketly.conf
  - deploy/proxmox/pocketly-sync.service
  - vercel.json
verified: 2026-12-21
---

# Progetto e Piano Implementativo: Autenticazione (PKT-12)

Questo documento definisce l'architettura, il modello crittografico, i flussi applicativi, le API backend e il piano operativo per introdurre l'autenticazione in **Pocketly**, tracciata in [Backlog di Pocketly](../backlog.md) sotto **PKT-12** e implementata in **PKT-25**.

---

## 1. Obiettivi e Decisioni Architetturali

L'autenticazione di Pocketly rispetta integralmente i principi cardine dell'app (**privacy-first**, **offline-first**, **Zero-Knowledge**, backend Python 3.9+ senza dipendenze esterne, compatibilità con le 6 combinazioni piattaforma × tema) ed è progettata su **due livelli complementari e incrementali**:

| Asse | Stato attuale | Progetto target (PKT-12) |
|---|---|---|
| **Uso locale / offline** | Accesso immediato senza account | **Invariato:** uso puramente locale sempre consentito senza login né server (incluso deploy statico Vercel). |
| **Privacy sul dispositivo (Livello A)** | Nessun blocco; IndexedDB in chiaro | **Blocco locale opzionale:** Lock screen + auto-lock + privacy screen + **cifratura AES-256-GCM at-rest** di `'finance-data'` e dei dati sensibili di `'sync-config'` (`SyncState.base` e `serverKey` finché è attiva la sync legacy), con sblocco rapido biometrico (WebAuthn PRF) o PIN / passphrase. |
| **Autenticazione server (Livello B)** | `POCKETLY_SYNC_KEY` statica unica | **Account su invito/admin** (self-hosted Proxmox) + **sessioni revocabili per dispositivo** (Refresh Token in cookie `HttpOnly` con rotazione + Access Token breve in RAM). |
| **Credenziali Zero-Knowledge** | Due segreti separati (`serverKey` + `password`) | **Master Password unica Zero-Knowledge** (`PBKDF2` → `HKDF` per `authKey` ⊥ `masterEncKey`) + **Envelope Encryption (`vaultDEK`)** + **Recovery Key**. |
| **Password Manager & Autofill** | Form sync con `serverKey` `autocomplete="off"` | **Piena compatibilità nativa** (Apple Passwords, Google Password Manager, Bitwarden, 1Password, KeePassXC, Proton Pass) su login, registrazione 2-step, cambio password e sblocco locale. |
| **Multi-utente e Famiglia** | Single-tenant (`current.json`, `push.json`) | **Multi-tenant SQLite WAL** (coordinato con [scalabilita.md](./scalabilita.md) §4.5) con archivi personali e **archivi condivisi coppia/famiglia** via key-wrapping **ECDH P-256**. |

---

## 2. Stato Attuale e Limiti Verificati sul Codice

Dall'analisi diretta del codice sorgente emergono cinque limiti strutturali che questa architettura risolve:

1. **Dati locali in chiaro in IndexedDB:** [`deviceDataStore`](../../src/services/storage.ts) salva `FinanceData` in chiaro sotto `DATA_KEY = 'finance-data'`. Anche [`useSyncStore`](../../src/stores/sync.ts) salva in chiaro nella chiave `'sync-config'` sia `serverKey` sia `state.base: FinanceData` (l'intera copia dell'ultima versione sincronizzata per il 3-way merge).
2. **Nessuna protezione di accesso sul dispositivo:** chiunque apra l'app su un telefono o PC sbloccato visualizza immediatamente saldi, spese e prestiti; inoltre lo switcher app di iOS/Android può catturare miniature con importi visibili.
3. **Chiave server statica e non revocabile per dispositivo:** [`server/main.py`](../../server/main.py) verifica un'unica `POCKETLY_SYNC_KEY` tramite `Authorization: Bearer` in `Handler.authorized` per tutti gli endpoint `/api/sync` e `/api/push/*`. Se un telefono viene smarrito, occorre ruotare `POCKETLY_SYNC_KEY` sul server e riconfigurare tutti gli altri dispositivi.
4. **Doppia credenziale poco ergonomica:** [`SyncSettings.vue`](../../src/components/SyncSettings.vue) richiede sia `serverKey` sia `password` di cifratura, ostacolando l'uso dei password manager.
5. **Single-tenant su file JSON:** [`Store`](../../server/main.py) (`current.json`, `history/v*.json`) e [`PushStore`](../../server/main.py) (`push.json`) non supportano utenti separati né archivi condivisi tra account distinti.

---

## 3. Modello Crittografico Zero-Knowledge (Envelope Encryption)

Tutta la crittografia lato client usa esclusivamente la **Web Crypto API** nativa del browser (estendendo i pattern già presenti in [`src/services/backupCrypto.ts`](../../src/services/backupCrypto.ts) e [`src/services/notifications/webpushCrypto.ts`](../../src/services/notifications/webpushCrypto.ts)), senza introdurre dipendenze esterne.

```mermaid
flowchart TD
    MP["Master Password utente (NFC)"] --> PBKDF2["PBKDF2-SHA-256 (600.000 iter + userSalt)"]
    PBKDF2 --> IKM["IKM (256 bit, solo in RAM)"]
    IKM --> HKDF_A["HKDF-SHA-256 (info: pocketly-auth-v1)"]
    IKM --> HKDF_E["HKDF-SHA-256 (info: pocketly-enc-v1)"]

    HKDF_A --> AUTH["authKey (inviata via HTTPS al server)"]
    AUTH --> SRV["Server: scrypt(authKey, serverSalt) -> auth_verifier"]

    HKDF_E --> MEK["masterEncKey (AES-256-GCM, mai sul server)"]
    MEK --> WRAP_PRIV["Cifra User Private Key (ECDH P-256)"]
    MEK --> WRAP_DEK["Cifra vaultDEK personale (AES-256-GCM)"]

    RK["Recovery Key (256 bit, salvata offline)"] --> WRAP_REC["Cifra backup masterKeyBundle (sul server)"]

    DEK["vaultDEK (256 bit casuale per archivio)"] --> DATA["Cifra FinanceData (AES-256-GCM + opzionale gzip)"]
    ECDH["ECDH P-256 effimero + chiave pubblica invitato"] --> SHARE["Condivisione vaultDEK con coppia/famiglia"]
```

### 3.1 Derivazione delle chiavi e separazione dei domini
- **Normalizzazione input:** `username` normalizzato (`trim().toLowerCase()`, regex `^[a-z0-9._-]{3,32}$`); `masterPassword` normalizzata con `password.normalize('NFC')` (come in `deriveKey` di `backupCrypto.ts`). Per le nuove registrazioni e i cambi Master Password si applica un pavimento rigido di almeno **12 caratteri** più controllo/indicatore di robustezza (decisione del punto 4 di [sicurezza.md](./sicurezza.md)); `MIN_PASSWORD_LENGTH = 8` in `backupCrypto.ts` resta solo per la compatibilità in lettura dei vecchi backup manuali v1 e dei dati legacy in migrazione.
- **Pre-login KDF params anti-enumerazione:** `POST /api/auth/params` accetta `{ "username": "..." }` e restituisce `{ "kdf": "PBKDF2-SHA256", "iterations": 600000, "salt": "<base64-16B>" }`. Se lo username non esiste, il server restituisce comunque un salt **sintetico deterministico** `HMAC-SHA256(server_pepper, normalized_username)[:16]`, impedendo di enumerare gli account esistenti.
- **Derivazione client:**
  1. `IKM = PBKDF2-SHA-256(masterPassword_NFC, userSalt, iterations)` → 256 bit importati come chiave `HKDF` in RAM.
  2. `authKey = HKDF-SHA-256(IKM, salt="", info="pocketly-auth-v1", len=256)` → inviata in base64 al server durante registrazione/login/cambio password. Il server calcola e memorizza esclusivamente `hashlib.scrypt(authKey, serverSalt, n=16384, r=8, p=1, dklen=32)` (disponibile nella stdlib Python 3.9+) confrontato con `hmac.compare_digest`.
  3. `masterEncKey = HKDF-SHA-256(IKM, salt="", info="pocketly-enc-v1", len=256)` → `CryptoKey` AES-256-GCM **non estraibile** (`extractable: false`). Non lascia mai il dispositivo.
- **Garanzia Zero-Knowledge:** nemmeno con l'accesso completo al database SQLite del server è possibile risalire a `authKey`, alla Master Password o a `masterEncKey`, né decifrare i dati finanziari.

### 3.2 Envelope Encryption (`vaultDEK`), Cambio Password e Recovery Key
- Ogni archivio (`vault_id`, UUID) dispone di una chiave dati casuale **`vaultDEK`** (AES-256-GCM 256 bit).
- I payload di sincronizzazione sono cifrati con `vaultDEK` in formato `EncryptedBackup` v2 (retrocompatibile in lettura con i backup v1 esportati manualmente, con `AAD = "pocketly-vault:<vaultId>:v2"` e supporto al campo opzionale `compression: 'gzip'` coordinato con [scalabilita.md](./scalabilita.md) §4.4).
- **Cambio Master Password senza ricifratura dello storico:** l'utente deriva una nuova coppia `(newAuthKey, newMasterEncKey)` con un nuovo `kdf_salt`, ri-cifra localmente solo la propria `encrypted_private_key` e i propri `wrapped_dek`, e invia l'aggiornamento atomico a `POST /api/auth/change-password`.
- **Recovery Key (recupero Zero-Knowledge senza SMTP):** alla registrazione il client genera una chiave casuale a 256 bit formattata in gruppi leggibili Base32 (`PKLY-XXXX-XXXX-...`), mostrata una sola volta con opzione copia, download `Blob` `.txt` e stampa in-page tramite CSS `@media print` (compatibile con la CSP `script-src 'self'` e `Cross-Origin-Opener-Policy: same-origin` di `PKT-14`, evitando popup `window.open()` con HTML/script inline). Da essa deriva una `recoveryWrapKey` (`HKDF-SHA-256`, `info = "pocketly-recovery-wrap-v1"`) che cifra con `AAD = "pocketly-recovery-v1"` un bundle `{ privateKeyPkcs8, personalVaultDek }` salvato sul server in `users.encrypted_recovery_blob`. In caso di dimenticanza della Master Password, l'amministratore self-hosted emette un token di reset monouso (via pannello Admin o CLI); l'utente inserisce token + Recovery Key + nuova Master Password, il client decifra il bundle localmente, lo ri-cifra con la nuova `masterEncKey` e completa il ripristino su `POST /api/auth/recover`.

### 3.3 Archivi Condivisi Coppia/Famiglia (ECDH P-256)
- Alla creazione dell'account ogni utente genera una coppia asimmetrica **ECDH P-256** (chiave pubblica in chiaro in `users.public_key`, chiave privata PKCS#8 cifrata con `masterEncKey`, `AAD = "pocketly-privkey-v1:<username>"`, e `vaultDEK` wrappata con `AAD = "pocketly-vault-dek-v1"`).
- **Condivisione di un vault:**
  1. Il proprietario richiede la chiave pubblica dell'invitato (`GET /api/users/{username}/public-key`).
  2. La UI calcola e mostra un **codice di verifica breve (Safety Fingerprint)** ricavato da `SHA-256(publicKey)` (`computeSafetyFingerprint`, 4 blocchi esadecimali `XXXX-XXXX-XXXX-XXXX`) verificabile di persona o via chat contro eventuali manomissioni del server.
  3. Il client genera una coppia ECDH P-256 effimera, deriva un segreto condiviso `ECDH(ephemeralPriv, inviteePub)` → `HKDF-SHA-256` (`info="pocketly-vault-share-v1:<vaultId>"`) → AES-256-GCM (`AAD = "pocketly-vault-share-wrap-v1:<vaultId>"`), cifra `vaultDEK` (`wrapVaultDekForRecipient`) e invia `{ username, ephemeralPub, wrappedDek, keyVersion }` a `POST /api/vaults/{vaultId}/invites`.
  4. L'invitato elenca gli inviti su `GET /api/vault-invites` e accetta: decifra `vaultDEK` con la propria chiave privata (`unwrapVaultDekFromSender`), lo ri-cifra con la busta «self» e lo salva su `POST /api/vaults/{vaultId}/invites/{id}/accept` in `vault_members`. Da quel momento sincronizza lo stesso `vault_id` con le proprie credenziali e sessioni revocabili.
- **Rimozione membro e rotazione chiave:** rimuovendo un membro, il proprietario genera una nuova `vaultDEK` (`key_version + 1`), la cifra per sé con la busta «self» (sotto) e tramite ECDH P-256 (`encodeEcdhWrappedDek`, riconosciuta automaticamente al login/refresh/cambio password da `unwrapMemberVaultDek`) verso le chiavi pubbliche dei soli membri rimanenti in un'unica operazione atomica su `DELETE /api/vaults/{vaultId}/members/{userId}` (rimuovendo anche `push_devices` dell'utente rimosso e revocando inviti obsoleti) e invia il successivo snapshot cifrato con la nuova chiave (`PUT /api/vaults/{vaultId}/sync` rifiuta con `409 key_version_mismatch` le versioni precedenti), garantendo *forward secrecy*.
  La rotazione porta con sé i dati: il client scarica lo snapshot del vault, lo ricifra con la nuova `vaultDEK` e lo invia come `snapshot: { baseVersion, payload }` nella stessa `DELETE`; il server scrive chiavi e dati in un'unica transazione (400 se il vault ha dati e lo snapshot manca, 409 `sync_conflict` se nel frattempo qualcuno ha scritto: il client riscarica e riprova). Anche il controllo `key_version` della `PUT` di sync sta nella transazione di scrittura.
  L'invito cifra verso la chiave mostrata e confermata (`getShareFingerprintForUser`), senza richiederla di nuovo, e ne memorizza l'impronta in IndexedDB (`vault-key-pins`). Prima della rotazione le chiavi dei membri che restano si confrontano con le impronte: se differiscono ci si ferma (`MemberKeyChangedError`); se su questo dispositivo mancano, l'utente le conferma (`UnverifiedMemberKeysError`).
- **Busta «self» (`wrapVaultDekForSelf`):** chi crea o accetta un archivio condiviso, e il proprietario a ogni rotazione, salva la propria `vaultDEK` cifrata con una chiave `HKDF` derivata dalla **propria chiave privata** (`info = "pocketly-vault-self-v1:<vaultId>"`), non dalla `masterEncKey`. Così la Recovery Key, che conserva la chiave privata, riapre anche gli archivi condivisi, il cambio password non riscrive queste buste e il server non può costruirne di false. Per questo l'id dell'archivio lo sceglie il client (`POST /api/vaults` con `id` UUID, 409 `vault_exists` se esiste). `POST /api/auth/recover/blob` restituisce la `wrappedDek` di ogni archivio e il recupero le rimanda tutte: la personale riscritta, le altre invariate.

---

## 4. Livello A — Blocco Locale dell'App e Cifratura IndexedDB At-Rest

Il Livello A opera **interamente sul dispositivo (100% offline)**, senza dipendere dal server: funziona anche per chi usa Pocketly solo in locale o dalla build statica su Vercel.

### 4.1 Cifratura At-Rest di IndexedDB (`src/services/localVault.ts`, `src/services/storage.ts`)
- **Stato predefinito (zero attrito):** blocco disattivato; `deviceDataStore` legge/scrive `'finance-data'` esattamente come oggi. `authCrypto.ts` riusa i codec condivisi di [`src/utils/base64.ts`](../../src/utils/base64.ts) (`bytesToBase64`, `base64ToBytes`, `bytesToBase64Url`, `base64UrlToBytes`, introdotti da `PKT-27` Fase 1).
- **Quando il blocco locale è attivo:**
  - Una chiave simmetrica locale `localDataKey` (AES-256-GCM 256 bit) vive **solo in RAM** dentro `useAuthStore` mentre l'app è sbloccata.
  - Su IndexedDB (chiave `'auth-local-config'`) vengono salvati esclusivamente i metadati di configurazione (timeout auto-lock, metodi abilitati) e i **wrapper cifrati** di `localDataKey`:
    1. **Wrapper primario (Passphrase locale o Master Password):** `PBKDF2-SHA-256` (600.000 iterazioni, salt casuale) + `AES-256-GCM`.
    2. **Wrapper biometrico opzionale (WebAuthn PRF):** credenziale locale creata via `navigator.credentials.create` con `authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' }` ed estensione `prf: { eval: { first: salt32 } }`. Non richiede backend (supportata su iOS/Safari 18+, Chrome Android/Desktop, macOS Touch ID, Windows Hello). L'output PRF a 32 byte derivato dall'hardware passa da HKDF-SHA-256 e sblocca `localDataKey` con Face ID / impronta. Prima di proporre o attivare l'opzione, l'app esegue un controllo preventivo su `location.hostname` (rilevazione IPv4/IPv6, disabilitando con grazia l'opzione con un messaggio chiaro anziché sollevare `SecurityError` su host IP) e verifica `getClientExtensionResults()?.prf?.enabled === true` con fallback pulito se non supportato.
    3. **Wrapper PIN locale opzionale (6+ cifre):** `PBKDF2-SHA-256` (600.000 iterazioni) + contatore errori persistito in `'auth-local-config'`. Dopo **5 errori consecutivi**, il wrapper PIN viene distrutto e l'app richiede obbligatoriamente la Passphrase/Master Password. La UI chiarisce esplicitamente che il PIN protegge da accessi casuali al telefono, mentre Biometria/Passphrase garantisce protezione crittografica piena anche contro estrazione fisica del profilo browser.
  - **Dati cifrati su disco (inclusi `SyncState.base` e `serverKey`):**
    - `'finance-data'` (gestito da `deviceDataStore` in [`src/services/storage.ts`](../../src/services/storage.ts)) viene salvato come envelope `EncryptedLocalRecord { format: 'pocketly-local-encrypted', version: 1, iv, data }` con `AAD = "pocketly-local-v1:finance-data"`.
    - In `'sync-config'` ([`src/stores/sync.ts`](../../src/stores/sync.ts)), l'intero blocco sensibile `{ serverKey, state }` (quindi sia `SyncState.base` sia `serverKey` finché è attiva la sync legacy) viene cifrato con la stessa `localDataKey` (`AAD = "pocketly-local-v1:sync-config"`), lasciando fuori solo `key: DerivedKey` che è un `CryptoKey` non estraibile. Questo chiude integralmente il punto 3 di [sicurezza.md](./sicurezza.md) già nella Fase A.
    - Preferenze di avvio (`localStorage`: `'locale'`, `'appearance-platform'`, `'appearance-theme'`) e metadati non finanziari (`'backup-meta'`, `'notification-config'`) restano in chiaro per consentire il primo render senza lampi di tema e la diagnostica.
    - **`LoadErrorScreen` preservata:** se il record locale cifrato è corrotto, `readStoredDataRaw()` consente comunque di scaricare il blob grezzo senza mai sovrascriverlo.
    - **`vaultDEK` dentro il blocco:** nel `sync-config` cifrato la chiave del vault sta nella parte `encrypted`, mai accanto: a app bloccata il cookie di refresh da solo non basta a decifrare. Senza blocco il record conserva una `CryptoKey` non estraibile. In RAM le DEK sono estraibili (chi ha `masterEncKey` le riaprirebbe comunque). Con un account, attivare il blocco richiede `masterEncKey` (`MasterKeyLockedError`, il modulo chiede la Master Password); i collegamenti di account non più presenti, di cui non si ha la chiave, vengono rimossi e rifatti al prossimo accesso (i dati restano).

### 4.2 Ciclo di Vita Avvio, Auto-Lock e Notifiche Discrete

```mermaid
sequenceDiagram
    autonumber
    participant Main as main.ts
    participant Auth as useAuthStore
    participant App as App.vue / LockScreen
    participant Fin as useFinanceStore
    participant Sync as useSyncStore

    Main->>Auth: init() (legge auth-local-config)
    alt Blocco locale non attivo
        Main->>Fin: init() -> carica finance-data
        Main->>Sync: init() -> avvia sync & notifiche
    else Blocco locale attivo
        Auth-->>App: locked = true (nessun FinanceData in RAM)
        App->>App: Mostra LockScreen (biometria / PIN / passphrase)
        Note over App: Nessuna vista, SearchModal o BackupReminder montati
        App->>Auth: unlock(...) -> decifra localDataKey in RAM
        Auth->>Fin: init() -> decifra finance-data tramite DataStore
        Auth->>Sync: init() -> decifra SyncState.base e riprende sync
    end
```

- **Auto-lock:** configurabile in Impostazioni → Sicurezza (`/impostazioni/sicurezza`, integrata in [`src/utils/settingsSections.ts`](../../src/utils/settingsSections.ts)): *Immediato* (al passaggio in background), *1 min*, *5 min* (predefinito), *15 min*, oppure *Solo manuale*, più azione rapida «Blocca ora».
- **Azzeramento RAM su `lock()`:** rimuove `localDataKey` e `accessToken` dalla memoria, resetta `useFinanceStore` tramite `resetForLock()` (costruito sopra `finance.dispose()` — già introdotto con `finance.init()` idempotente da `PKT-27` Fase 1 — azzerando anche `data = createEmptyData()` in RAM), ferma il polling in `useSyncStore`, chiama `useNotificationsStore().cleanup()` (introdotto da `PKT-27` Fase 1) e chiude modali/Omnisearch.
- **Privacy Screen nello switcher app:** al passaggio su `document.visibilityState === 'hidden'` (quando il blocco è attivo), `App.vue` rende un overlay opaco con il solo marchio Pocketly per impedire anteprime sensibili nello switcher di iOS/Android.
- **Notifiche discrete e tocco sicuro:** opzione booleana in `NotificationConfig` («Nascondi importi e descrizioni nelle notifiche») che fa generare a [`useNotificationsStore`](../../src/stores/notifications.ts) testi generici ("Hai una scadenza in Pocketly") sia per i promemoria locali sia per i payload cifrati inviati al server push. Inoltre, quando l'utente tocca una notifica, [`public/push-worker.js`](../../public/push-worker.js) valida il percorso con `safeAppPath` (`PKT-14`) e invia `POCKETLY_NAVIGATE`: in `src/main.ts`, se `auth.locked === true`, la navigazione non bypassa mai `LockScreen` e viene accodata per essere applicata solo dopo lo sblocco.

### 4.3 Compatibilità Nativa con Password Manager e Autofill
Il modello a **Master Password unica** rende Pocketly compatibile con Apple Passwords / iCloud Keychain, Google Password Manager, Bitwarden, 1Password, KeePassXC e Proton Pass. Tutti i moduli di autenticazione devono rispettare questi contratti HTML:

1. **Form di Login:**
   - `<form method="post" @submit.prevent="onLogin">` con `<button type="submit">` esplicito.
   - `<input type="text" name="username" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" />`
   - `<input type="password" name="password" autocomplete="current-password" />`
   - Navigazione SPA reale (cambio route / smontaggio form) al successo, così tutti i password manager rilevano l'invio e propongono *Salva password*.
2. **Form di Registrazione con invito in 2 step:**
   - **Step 1 (Verifica invito):** solo campo codice invito `type="text" autocomplete="one-time-code"` (mai `type="password"`, così i password manager non lo confondono con la password).
   - **Step 2 (Credenziali account):** `<form>` pulito con soli `autocomplete="username"` e `autocomplete="new-password"` (+ conferma `autocomplete="new-password"` e attributo `passwordrules` per Safari/iOS Passwords).
3. **Cambio Master Password:**
   - Include `autocomplete="username"` (`readonly`), `autocomplete="current-password"` (attuale) e `autocomplete="new-password"` (nuova + conferma) per innescare automaticamente *"Aggiorna password salvata"*.
4. **Schermata di sblocco (`LockScreen.vue`):**
   - **Sblocco con Master Password / passphrase:** `<form>` contenente `<input type="text" name="username" autocomplete="username" :value="auth.username || 'pocketly-local'" readonly class="sr-only" tabindex="-1" aria-hidden="true" />` (mai `display: none`) + `<input type="password" name="password" autocomplete="current-password" />`, abilitando l'autofill 1-tap anche allo sblocco.
   - **Campo PIN locale (6 cifre):** marcato esplicitamente come **non-password** (`type="text" inputmode="numeric" autocomplete="off"`, mascheramento CSS `-webkit-text-security: disc`, attributi `data-1p-ignore`, `data-bwignore="true"`, `data-lpignore="true"`) per evitare che il password manager sovrascriva per errore la Master Password con il PIN.
5. **Nota WebAuthn PRF, hostname Proxmox e CSP/Permissions-Policy:**
   - I password manager funzionano in HTTPS sia su IP sia su hostname, ma **la specifica WebAuthn vieta indirizzi IP nudi come `rpId`**. Poiché [`deploy/proxmox/make-cert.sh`](../../deploy/proxmox/make-cert.sh) (`PKT-14`) crea una CA con `nameConstraints` critico ristretto al solo IP del container ed esclusione totale dei nomi DNS (`excluded;DNS:""`), **sul deploy Proxmox su IP lo sblocco biometrico WebAuthn PRF è automaticamente disabilitato** (non basta aggiungere un DNS locale riusando la CA corrente) e degrada con grazia a Passphrase (con autofill Password Manager) + PIN locale. La biometria WebAuthn PRF resta attiva su `localhost`, su Vercel e su un eventuale futuro dominio HTTPS con certificati pubblici ACME / Let's Encrypt (vedi [sicurezza.md](./sicurezza.md) §2.1 e [deploy/proxmox/README.md](../../deploy/proxmox/README.md)), oppure previa estensione esplicita di `make-cert.sh`.
   - Le intestazioni introdotte da `PKT-14` in [`deploy/proxmox/nginx/pocketly.conf`](../../deploy/proxmox/nginx/pocketly.conf) e [`vercel.json`](../../vercel.json) (`Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()` e `Content-Security-Policy` con `form-action 'self'`) **non** bloccano WebAuthn PRF `platform` né i password manager sui form descritti sopra.

---

## 5. Livello B — Account, Sessioni Revocabili e Backend Multi-Tenant

### 5.1 Sessioni Revocabili: Cookie `HttpOnly` con Rotazione + Access Token in RAM
In sostituzione della chiave statica `serverKey` salvata in IndexedDB:
- **Refresh Token opaco (256 bit casuali):** emesso dal server in un cookie `HttpOnly; Secure; SameSite=Strict; Path=/api/auth` (durata 30 giorni sliding). Sul server è memorizzato solo `SHA-256(refreshToken)` nella tabella `sessions`.
  - **Rotazione e rilevamento furto:** ogni chiamata a `POST /api/auth/refresh` invalida il vecchio refresh token e ne emette uno nuovo nella stessa `token_family`. Se un refresh token già speso viene ripresentato, il server revoca l'intera `token_family` (protezione contro clonazione del cookie).
  - **Protezione CSRF su `/api/auth/refresh` e `/api/auth/logout`:** oltre a `SameSite=Strict`, il server verifica la presenza dell'header personalizzato `X-Pocketly-Client: 1` e la corrispondenza dell'header `Origin` con `Host`. Poiché `PKT-14` imposta `Referrer-Policy: no-referrer`, l'header `Referer` è sempre assente mentre `Origin` viene inviato sulle `POST` same-origin: il server verifica **esclusivamente `Origin` vs `Host`** (senza mai fare fallback su `Referer`) e Nginx in `location /api/` deve usare `proxy_set_header Host $http_host;` così eventuali porte non standard coincidono con `Origin`.
- **Access Token breve (15 minuti):** tenuto esclusivamente in **RAM** (`useAuthStore`), inviato come `Authorization: Bearer <accessToken>` verso `/api/vaults/*`, `/api/sessions/*`, `/api/admin/*`. Firmato con `HMAC-SHA256` (`POCKETLY_TOKEN_SECRET`), con verifica di una cache in memoria delle sessioni revocate così che **`DELETE /api/sessions/{id}` revochi immediatamente un telefono perso o rubato** senza attendere la scadenza dei 15 minuti.
- **Compatibilità offline-first:** offline l'app lavora normalmente sui dati locali senza chiamare `/api/auth/refresh`; al ritorno della rete rinnova l'Access Token in modo trasparente tramite il cookie `HttpOnly` e riprende la sincronizzazione e la pianificazione Web Push.

### 5.2 Schema SQLite WAL (Unificato con `scalabilita.md` §4.5)
Un singolo database `POCKETLY_DATA_DIR/pocketly.db` gestito con `sqlite3` della libreria standard Python (`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;`):

| Tabella | Colonne principali e chiavi | Ruolo |
|---|---|---|
| `users` | `id PK`, `username UNIQUE`, `role` (`admin`/`member`), `kdf_salt`, `kdf_iterations`, `auth_verifier`, `public_key`, `encrypted_private_key`, `encrypted_recovery_blob`, `created_at`, `disabled_at` | Identità account e blob crittografici Zero-Knowledge |
| `invites` | `id PK`, `code_hash UNIQUE`, `created_by`, `role`, `expires_at`, `used_by`, `used_at`, `revoked_at` | Inviti monouso con scadenza generati da admin/CLI |
| `password_resets` | `id PK`, `user_id`, `token_hash UNIQUE`, `created_by`, `expires_at`, `used_at` | Token di reset emessi da admin per il recupero tramite Recovery Key |
| `sessions` | `id PK`, `user_id`, `device_id`, `device_name`, `refresh_hash UNIQUE`, `token_family`, `created_at`, `last_seen_at`, `expires_at`, `revoked_at` | Sessioni attive per dispositivo e revoca immediata |
| `vaults` | `id PK`, `kind` (`personal`/`shared`), `name`, `key_version`, `created_by`, `created_at` | Archivi finanziari personali e condivisi |
| `vault_members` | `(vault_id, user_id) PK`, `role` (`owner`/`editor`), `wrapped_dek`, `key_version`, `added_at` | Appartenenza e `vaultDEK` cifrata per singolo membro |
| `vault_invites` | `id PK`, `vault_id`, `invited_user_id`, `invited_by`, `ephemeral_pub`, `wrapped_dek`, `key_version`, `status`, `created_at` | Inviti pendenti per archivi condivisi (ECDH P-256) |
| `sync_state` | `vault_id PK`, `version`, `updated_at`, `payload_json` | Stato cifrato corrente per archivio (`vault_id` = `tenant_id` di `scalabilita.md` §4.5) |
| `sync_history` | `(vault_id, version) PK`, `payload_json` | Ultime `HISTORY_KEEP = 30` versioni cifrate per archivio |
| `push_meta` | `key PK`, `value_json` | Coppia chiavi VAPID del server |
| `push_devices` | `(vault_id, device_id) PK`, `user_id`, `endpoint`, `p256dh`, `auth`, `updated_at` | Sottoscrizioni Web Push isolate per archivio e utente |
| `push_schedule` | `(vault_id, id, device_id) PK`, `fire_at`, `payload` + indice su `fire_at` | Promemoria cifrati `aes128gcm` con query indicizzata |
| `push_sent` | `(vault_id, item_key) PK`, `sent_at` | Deduplicazione invii push (retention 30 giorni) |

### 5.3 Specifica Endpoint API REST (v2)

| Metodo | Endpoint | Auth | Descrizione |
|---|---|---|---|
| `GET` | `/api/health` | Pubblico | `{"service": "pocketly-sync", "api": 2, "authMode": "accounts" \| "legacy"}` |
| `POST` | `/api/auth/params` | Pubblico | Parametri KDF (`kdf`, `iterations`, `salt`) anti-enumerazione per `username` |
| `POST` | `/api/auth/register` | Codice invito | Crea utente, vault personale, chiavi cifrate e prima sessione (`Set-Cookie`) |
| `POST` | `/api/auth/login` | Credenziali | Verifica `authKey` (`scrypt`), emette `accessToken` + cookie `HttpOnly`, restituisce chiavi cifrate e vault |
| `POST` | `/api/auth/refresh` | Cookie + CSRF header | Ruota refresh token (rileva reuse) e restituisce nuovo `accessToken` |
| `POST` | `/api/auth/logout` | Cookie / Bearer | Revoca sessione corrente e cancella cookie |
| `POST` | `/api/auth/change-password` | Bearer | Aggiorna atomicamente `kdf_salt`, `auth_verifier`, `encrypted_private_key`, `wrapped_dek`; revoca opzionale altre sessioni |
| `POST` | `/api/auth/recover` | Token reset admin | Ripristina accesso con nuove chiavi derivate client-side dalla Recovery Key |
| `GET` | `/api/sessions` | Bearer | Elenco dispositivi collegati (`id`, `deviceName`, `lastSeenAt`, `current`) |
| `DELETE` | `/api/sessions/{id}` | Bearer | Revoca immediata sessione e rimozione sottoscrizioni push di quel `device_id` |
| `GET` / `POST` | `/api/admin/invites` | Bearer (`admin`) | Lista e creazione inviti monouso con scadenza (anche via CLI) |
| `POST` | `/api/admin/password-resets` | Bearer (`admin`) | Emissione token di reset monouso per utente con Recovery Key |
| `GET` / `POST` | `/api/vaults` | Bearer | Lista vault accessibili e creazione nuovo vault condiviso |
| `GET` | `/api/users/{username}/public-key` | Bearer | Chiave pubblica ECDH P-256 per invito a vault condiviso |
| `GET` | `/api/vaults/{vaultId}/members` | Bearer (membro) | Lista membri (`publicKey`, `role`, `keyVersion`) e inviti pendenti (solo `owner`) |
| `POST` | `/api/vaults/{vaultId}/invites` | Bearer (`owner`) | Invito con `ephemeralPub`, `wrappedDek` cifrato ECDH P-256 e `keyVersion` |
| `GET` | `/api/vault-invites` | Bearer | Lista inviti vault ricevuti in attesa per l'utente corrente |
| `POST` | `/api/vaults/{vaultId}/invites/{id}/accept` | Bearer | Accettazione invito con `wrappedDek` ri-cifrato sotto `masterEncKey` |
| `POST` / `DELETE` | `/api/vaults/{vaultId}/invites/{id}/decline\|revoke` | Bearer | Rifiuto invito (`decline`) o revoca (`revoke` / `DELETE`, `owner`) |
| `DELETE` | `/api/vaults/{vaultId}/members/{userId}` | Bearer (`owner`) | Rimozione membro + rotazione atomica `key_version + 1` e `memberDeks` |
| `GET` / `PUT` | `/api/vaults/{vaultId}/sync` | Bearer (membro) | Sync cifrata E2E con `ETag`/`If-None-Match` e `409 Conflict` |
| `*` | `/api/vaults/{vaultId}/push/*` | Bearer (membro) | `config`, `subscription` (`PUT`/`DELETE`), `schedule` (`PUT`), `test` (`POST`) |

### 5.4 Multi-Vault sul Frontend
- Se l'utente partecipa a un solo vault (personale), la UI non mostra alcun selettore aggiuntivo in `AppHeader.vue` (zero complessità per l'utente singolo).
- Se l'utente partecipa a più vault (es. *Personale* + *Casa/Famiglia*), `AppHeader.vue` mostra un selettore compatto che invoca `auth.switchVault(vaultId)` chiudendo e riinizializzando in isolamento `finance`, `sync`, `backup` e `notifications`. La creazione di archivi condivisi, la verifica del Safety Fingerprint e l'accettazione/gestione di inviti e membri risiedono in [`VaultSharingSection.vue`](../../src/components/settings/VaultSharingSection.vue) dentro `/impostazioni/sicurezza`. Poiché `masterEncKey` resta esclusivamente in RAM, dopo un ricaricamento della pagina `VaultSharingSection.vue` mostra un piccolo sblocco con Master Password (`auth.unlockMasterKey` / `MasterKeyLockedError`) prima di eseguire operazioni cifrate sui vault condivisi; lo sblocco tenta anche in modo best-effort (senza bloccare l'uso offline) di ricollegare o ritentare la sync dell'archivio attivo rimasto scollegato o in errore dopo il reload. Logout, disconnessione da `/impostazioni/sincronizzazione` e revoca del dispositivo corrente passano da `auth.leaveAccountSession`, che attende la chiusura di eventuali sync in volo (`sync.waitForIdle()`), chiude la sessione e riporta lo stato al vault locale preservando `sync-config:<vaultId>` per riprendere il merge a 3 vie al rientro.
- In IndexedDB le chiavi vengono namespaced per archivio tramite gli helper di [`localVault.ts`](../../src/services/localVault.ts) (`financeDataKey`, `syncConfigKey`, `backupMetaKey`, `notificationConfigKey`, `notificationShownKey`, oltre ad `ACTIVE_VAULT_ID_KEY` e `AUTH_VAULTS_META_KEY` per il boot offline), mantenendo `'finance-data'` come chiave di default e `migrateDefaultDataToVault` solo per il vault personale (senza contaminare gli archivi condivisi). Le migrazioni at-rest `migrateLocalStorageToEncrypted` / `migrateLocalStorageToPlaintext` cifrano e decifrano atomicamente tutte le chiavi multi-vault esistenti.
- [`public/push-worker.js`](../../public/push-worker.js) isola `'notifications-shown:<vaultId>'` e prefissa il `tag` per `vaultId`, mantenendo ogni URL di destinazione compatibile con `safeAppPath` (`/ricorrenti?vault=<vaultId>`) e cambiando automaticamente archivio al clic tramite `handlePushNavigate`.

---

## 6. Migrazione da `POCKETLY_SYNC_KEY`, Deploy Proxmox e Sicurezza

### 6.1 Onboarding Admin e Transizione Zero-Data-Loss
1. **Bootstrap su Proxmox:** comando CLI `python3 server/main.py --create-invite --admin` (o modulo dedicato `server/cli.py`) che stampa un codice invito admin monouso valido 1 ora.
2. **Modalità transitoria (`legacy` → `accounts`):**
   - Finché `pocketly.db` non contiene utenti e `POCKETLY_SYNC_KEY` è configurata, il server risponde `authMode: "legacy"` mantenendo operativi `/api/sync` e `/api/push/*`.
   - Alla creazione del primo account admin, il dispositivo già sincronizzato (o un import da `current.json` + vecchia password) ricifra i dati sotto la nuova `vaultDEK` del vault iniziale; i file legacy `current.json`, `push.json` e `history/v*.json` vengono archiviati (`.migrated` / `history-legacy/`) senza mai essere cancellati, restando apribili con «Importa backup».
   - Completata la migrazione, gli endpoint legacy rispondono `410 Gone` guidando i dispositivi ancora vecchi al login account.

### 6.2 Hardening, Rate Limiting e Coordinamento con `PKT-14` / `PKT-18`
- **Refresh tra schede:** `refreshSession` chiama `/api/auth/refresh` dentro `navigator.locks.request('pocketly-refresh')`: il cookie è condiviso e due rotazioni insieme sembrerebbero un riuso del token (revoca della famiglia). Senza Web Locks (Safari prima del 15.4) resta il solo single-flight per scheda.
- **Rate limiting a doppio asse:** estendere `Failures` in [`server/main.py`](../../server/main.py) con contatori separati per IP (`X-Real-IP`, fidato solo su loopback `127.0.0.1`) e per `username` su `/api/auth/login`, `/api/auth/register`, `/api/auth/recover`, integrando il pruning automatico della mappa in memoria già specificato in [scalabilita.md](./scalabilita.md) §4.1.
- **Nginx (`deploy/proxmox/nginx/pocketly.conf`):** `PKT-14` ha già introdotto su Nginx e [`vercel.json`](../../vercel.json) `Content-Security-Policy`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin` e `server_tokens off`, escludendo **HSTS su IP** ([sicurezza.md](./sicurezza.md) §2.2; HSTS resta applicabile solo su un futuro dominio pubblico). Gli interventi di `PKT-25` in `pocketly.conf` si limitano quindi a `location /api/`: usare `proxy_set_header Host $http_host;`, preservare il passaggio trasparente di `Origin`, `Cookie` e `Set-Cookie`, e mantenere gli `add_header` locali (`X-Content-Type-Options "nosniff" always`, `Cache-Control "no-store" always`, ricordando che Nginx non eredita gli `add_header` del blocco `server`).
- **Hardening Web Push preservato (`PKT-14`):** nella migrazione a SQLite (`PKT-25.4`) e negli endpoint `/api/vaults/{vaultId}/push/*` (`PKT-25.5`) vanno preservate tutte le guardie introdotte in [`server/webpush.py`](../../server/webpush.py): `valid_endpoint` solo verso `https` pubblici (senza eccezioni `127.0.0.1`/`localhost`), `_NoRedirect` e log con solo `endpoint_host(endpoint)`. Inoltre, la segregazione per `vault_id` di `GET /api/vaults/{vaultId}/push/config` risolve la nota minore su `GET /api/push/config` segnalata in [sicurezza.md](./sicurezza.md) §3.
- **Privacy nei log:** `Handler.log_message` non deve mai registrare username, token, cookie, codici invito o payload.
- **Zero-downtime SQLite:** la migrazione dello storage server in SQLite WAL della Fase B1 realizza contemporaneamente la **Fase 3 di [scalabilita.md](./scalabilita.md)** (`PKT-18`), evitando di scrivere due backend diversi.

---

## 7. Piano Implementativo a 3 Fasi (Guida Operativa per PKT-25)

L'implementazione è tracciata nel backlog in **PKT-25** (attività ombrello) ed è scomposta in **9 sotto-task operativi sequenziali** (`PKT-25.1`–`PKT-25.9`) raggruppati nelle tre fasi indipendenti:

| Sotto-task | Fase | Ambito | Dipendenze | Coordinamento |
|---|---|---|---|---|
| **PKT-25.1** | A | `authCrypto.ts` (riuso `base64.ts`), `localVault.ts`, cifratura IndexedDB at-rest (`'finance-data'` e `{ serverKey, state }` in `'sync-config'`), `finance.resetForLock()` sopra `dispose()` e check host IP | — | `PKT-14` punto 3; `PKT-27` Fase 1 già unita (`base64.ts`, `finance.init()`/`dispose()`) |
| **PKT-25.2** | A | `useAuthStore`, boot condizionato (`main.ts`, `App.vue`), coda `POCKETLY_NAVIGATE` da locked, `notifications.cleanup()`, auto-lock, `LockScreen.vue` e privacy screen | `PKT-25.1` | Contratti password manager (§4.3); `push-worker.js` `safeAppPath` (`PKT-14`) |
| **PKT-25.3** | A | `/impostazioni/sicurezza` (`SettingsSecuritySection.vue`), degradazione WebAuthn PRF su IP Proxmox e notifiche discrete | `PKT-25.2` | `make-cert.sh` (`excluded;DNS:""`); chiude e rende rilasciabile la **Fase A** |
| **PKT-25.4** | B1 | Storage backend SQLite WAL multi-tenant (`server/db.py`), migrazione zero-data-loss da JSON legacy e preservazione hardening push | — | Realizza `PKT-18` Fase 3; `PKT-14` (`webpush.py`); `PKT-27` §4.7 |
| **PKT-25.5** | B1 | `server/auth.py`, sessioni `HttpOnly` revocabili, CSRF solo `Origin` vs `Host`, API REST v2, isolamento `push/config` per `vault_id`, rate limiting IP+username e CLI admin | `PKT-25.4` | `PKT-14` (`Referrer-Policy`, `webpush.py`); `PKT-18` §4.1; dual-mode `legacy` → `accounts` |
| **PKT-25.6** | B1 | Envelope Encryption client (`vaultDEK`, Recovery Key), policy Master Password ≥ 12 caratteri + robustezza e client API auth/sync/push (riuso `http.ts`) | `PKT-25.1`, `PKT-25.5` | `PKT-14` punto 4; `PKT-18` §4.4; `PKT-27` Fase 1 (`http.ts`) |
| **PKT-25.7** | B1 | UI Account (login, registrazione 2-step, Recovery Key `@media print`/Blob, cambio password, dispositivi, admin), migrazione guidata legacy e deploy Proxmox (`$http_host`) | `PKT-25.3`, `PKT-25.6` | `PKT-14` punto 4 + CSP/COOP + Nginx (no HSTS su IP); chiude la **Fase B1** |
| **PKT-25.8** | B2 | Crittografia condivisione ECDH P-256, Safety Fingerprint e API membri/inviti con rotazione `key_version + 1` | `PKT-25.7` | *Forward secrecy* su rimozione membro |
| **PKT-25.9** | B2 | Storage IndexedDB namespaced per `vaultId`, allineamento `push-worker.js`, selettore archivio (solo con ≥ 2 vault) e UI condivisione famiglia | `PKT-25.8` | Chiude la **Fase B2** e `PKT-25` |

### Fase A — Blocco Locale dell'App e Cifratura IndexedDB At-Rest (Solo Frontend)
*Zero impatti sul server; rilasciabile subito, funziona offline e su Vercel. Risolve integralmente il punto 3 di `PKT-14` (`PKT-25.1` → `PKT-25.3`).*
- **`PKT-25.1` (Crypto & IndexedDB at-rest):**
  - `src/services/authCrypto.ts`: helper Web Crypto (`PBKDF2`, `HKDF` separazione domini, wrap/unwrap AES-256-GCM, WebAuthn PRF con rilevazione host IPv4/IPv6), riusando [`src/utils/base64.ts`](../../src/utils/base64.ts) già introdotto da `PKT-27` Fase 1.
  - `src/services/localVault.ts`: cifratura/decifratura at-rest di `EncryptedLocalRecord` (`'finance-data'` e `{ serverKey, state }` in `'sync-config'`).
  - Aggiornamento `src/services/storage.ts` (integrazione opzionale `localVault` dentro `deviceDataStore`, preservando `readStoredDataRaw`), `src/stores/sync.ts` (cifratura `{ serverKey, state }`, inclusa `SyncState.base`) e `src/stores/finance.ts` (`resetForLock()` sopra `finance.dispose()`, azzerando `data` in RAM; `init()` idempotente e `dispose()` sono già disponibili da `PKT-27` Fase 1).
  - Test: `authCrypto.test.ts`, `localVault.test.ts`, test storage/corruzione, test cifratura `'sync-config'` e `resetForLock()` di `finance.ts`.
- **`PKT-25.2` (Store auth, boot, auto-lock e `LockScreen`):**
  - `src/stores/auth.ts`: stato `locked`, `localLockEnabled`, `unlock()`, `lock()` (che chiama anche `notifications.cleanup()`), auto-lock timer e gestione wrapper (passphrase / WebAuthn PRF / PIN con limite 5 tentativi).
  - `src/components/LockScreen.vue`: schermata di sblocco accessibile (6 combinazioni piattaforma × tema, contratti HTML password manager, campo PIN isolato) + privacy overlay.
  - Aggiornamento `src/main.ts` e `src/App.vue` (boot condizionato a `auth.locked`, accodamento di `POCKETLY_NAVIGATE` proveniente da `push-worker.js` `safeAppPath` finché `locked === true`, + privacy screen), `src/i18n/it.ts` e `src/i18n/en.ts`.
  - Test: `stores/auth.test.ts` (lock/unlock, limite tentativi PIN, auto-lock, azzeramento RAM, coda navigazione push).
- **`PKT-25.3` (Impostazioni Sicurezza e notifiche discrete):**
  - `src/components/settings/SettingsSecuritySection.vue`: pannello Impostazioni → Sicurezza (`/impostazioni/sicurezza`) registrato in `src/utils/settingsSections.ts`, `src/router/index.ts`, `src/views/SettingsView.vue` e `src/components/settings/SettingsIndex.vue`; gestione chiara della non disponibilità WebAuthn PRF su IP Proxmox (`make-cert.sh` con `excluded;DNS:""`) e migrazione chiaro ↔ cifrato di `'finance-data'` e `'sync-config'`.
  - Aggiornamento `src/stores/notifications.ts`, `src/domain/notifications.ts` e `src/components/NotificationSettings.vue` per l'opzione notifiche discrete (`discreet`).

### Fase B1 — Account Zero-Knowledge, Sessioni Revocabili e Backend SQLite Multi-Utente
*Coordina e realizza anche la Fase 3 di `PKT-18` ([scalabilita.md](./scalabilita.md) §4.5) e assorbe il punto 4 di `PKT-14` (sincronizzazione solo con account registrato + minimo 12 caratteri e robustezza Master Password; `PKT-25.4` → `PKT-25.7`).*
- **`PKT-25.4` (Backend SQLite WAL e migrazione legacy):**
  - `server/db.py`: schema SQLite WAL (`users`, `invites`, `password_resets`, `sessions`, `vaults`, `vault_members`, `vault_invites`, `sync_state`, `sync_history`, `push_*`), migrazione zero-data-loss da JSON legacy, preservando le guardie `PKT-14` di `server/webpush.py` (`valid_endpoint` solo `https` pubblici senza `localhost`, `_NoRedirect`, `endpoint_host` nei log).
- **`PKT-25.5` (Motore auth backend, API v2 e CLI admin):**
  - `server/auth.py`: `scrypt`, salt sintetico anti-enumerazione, HMAC access token + cache revoca immediata, cookie `HttpOnly` refresh rotation + detection reuse, protezione CSRF solo su `Origin` vs `Host` (mai `Referer` per via di `Referrer-Policy: no-referrer`) + `X-Pocketly-Client: 1`, rate limiting per IP + username.
  - `server/main.py` e `server/cli.py`: nuovi endpoint `/api/auth/*`, `/api/sessions/*`, `/api/admin/*`, `/api/vaults/{vaultId}/sync`, `/api/vaults/{vaultId}/push/*` (con `push/config` isolato per `vault_id` e guardie `webpush.py` preservate), modalità dual-mode `legacy`/`accounts` (`410 Gone` a migrazione completata) e CLI bootstrap admin/inviti.
  - `server/test_main.py` (e test dedicati auth/db): copertura completa di login, anti-enumerazione, refresh rotation + reuse revocation, CSRF `Origin` vs `Host`, revoca immediata sessione, isolamento tra vault (sync e push con endpoint `https://` pubblici + sender mockato), migrazione legacy.
- **`PKT-25.6` (Envelope Encryption client e API layer):**
  - Estensione `src/services/authCrypto.ts` e `src/services/backupCrypto.ts` (`authKey` ⊥ `masterEncKey`, `vaultDEK` v2, Recovery Key, minimo rigido 12 caratteri + policy robustezza per nuove Master Password lasciando `MIN_PASSWORD_LENGTH = 8` solo per backup/migrazione legacy v1).
  - `src/services/auth/api.ts`: client REST per `/api/auth/*`, `/api/sessions/*`, `/api/admin/*`, `/api/vaults/*` costruito sopra [`src/services/http.ts`](../../src/services/http.ts) (`createHttpClient`, già introdotto da `PKT-27` Fase 1) con `credentials: 'same-origin'` e header `X-Pocketly-Client: 1`.
  - `src/services/sync/api.ts`, `src/services/sync/engine.ts`, `src/services/notifications/api.ts`, `src/stores/auth.ts`, `src/stores/sync.ts`, `src/stores/notifications.ts`: supporto `/api/vaults/{vaultId}/*` e refresh automatico su `401` con Access Token in RAM.
- **`PKT-25.7` (UI Account e Deploy Proxmox):**
  - UI Account/Login/Registrazione 2-step (piena compatibilità password manager), Recovery Key con copia, download `Blob` `.txt` e stampa in-page `@media print` (compatibile con CSP `script-src 'self'` e COOP `same-origin` di `PKT-14`), Cambio Master Password, Gestione Dispositivi collegati, migrazione guidata legacy e pannello Inviti Admin dentro `/impostazioni/sicurezza` e `SyncSettings.vue`.
  - Deploy (`deploy/proxmox/`): aggiornamento `install-sync.sh`, `pocketly-sync.service`, `nginx/pocketly.conf` (`proxy_set_header Host $http_host;` in `location /api/` preservando gli `add_header` di `PKT-14`, senza HSTS su IP) e documentazione `deploy.md`.

### Fase B2 — Archivi Condivisi Coppia/Famiglia (Zero-Knowledge ECDH P-256)
*Dipende dalla Fase B1 (`PKT-25.8` → `PKT-25.9`).*
- **`PKT-25.8` (Crittografia ECDH P-256 & API backend):** key-wrapping ECDH P-256 della `vaultDEK`, calcolo **Safety Fingerprint**, endpoint `/api/users/{username}/public-key`, `/api/vaults/{vaultId}/invites/*`, `DELETE /api/vaults/{vaultId}/members/{userId}` con rotazione `key_version + 1` e test end-to-end ECDH + *forward secrecy*.
- **`PKT-25.9` (Storage Multi-Vault & UI famiglia):** chiavi IndexedDB namespaced per `vaultId`, isolamento sync/push multi-vault e allineamento di [`public/push-worker.js`](../../public/push-worker.js) (`notifications-shown` e `safeAppPath`), creazione archivio condiviso, flusso invito con verifica Safety Fingerprint, accettazione invito, rimozione membro e selettore archivio attivo (visibile solo con ≥ 2 vault).

### Checklist di Verifica Finale per l'Implementazione (PKT-25)
- `npm run test`, `npm run typecheck`, `npm run test:server`, `npm run build`, `npm run docs:check` tutti verdi.
- Verifica manuale password manager (salvataggio, autofill, aggiornamento) su Safari/iOS Passwords, Chrome/Google Password Manager e almeno un gestore esterno (es. Bitwarden/1Password), accertandosi che il campo PIN non sovrascriva mai la Master Password.
- Verifica con `Content-Security-Policy` e `Cross-Origin-Opener-Policy` attivi (`PKT-14`), inclusi copia/download/stampa in-page della Recovery Key, e verifica su IP Proxmox del messaggio chiaro di non disponibilità WebAuthn PRF con fallback fluido a Passphrase/PIN.
- Verifica visiva di `LockScreen`, modali login/registrazione e `/impostazioni/sicurezza` su tutte le **6 combinazioni piattaforma × tema** (`ios` / `android` / `desktop` × `light` / `dark`) usando esclusivamente i gettoni semantici di `src/style.css`.
- Aggiornamento contestuale di `docs/riferimento/mappa-codice.md`, `docs/architettura/dati-e-sincronizzazione.md`, `docs/architettura/backend.md`, `docs/architettura/deploy.md`, `docs/architettura/frontend.md` e `docs/guide/test-utente.md`.
