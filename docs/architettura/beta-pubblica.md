---
source-files:
  - server/db.py
  - server/auth.py
  - server/main.py
  - server/cli.py
  - src/services/auth/api.ts
  - src/stores/auth.ts
  - src/components/settings/AccountAuthPanel.vue
  - src/components/settings/AccountManageSection.vue
  - src/i18n/it.ts
  - src/i18n/en.ts
  - deploy/proxmox/nginx/pocketly.conf
  - deploy/proxmox/install-sync.sh
verified: 2026-12-03
---

# Progetto e Piano Implementativo: Beta Pubblica, Registrazione Aperta, SMTP ed Eliminazione Account (PKT-29)

Questo documento raccoglie l'analisi, le decisioni confermate e le specifiche tecniche operative per estendere l'autenticazione di **Pocketly** (introdotta con `PKT-25`) dal solo scenario *self-hosted su invito* alla distribuzione verso **utenti reali esterni** su dominio HTTPS pubblico, tracciata in [Backlog di Pocketly](../backlog.md) sotto **PKT-29** (`PKT-29.1`–`PKT-29.3`).

---

## 1. Obiettivi e Decisioni Confermate

L'obiettivo di `PKT-29` è abilitare onboarding autonomo, verifica email, recupero self-service della password, eliminazione account e deploy pubblico su HTTPS preservando integralmente:

1. **Modalità self-hosted intatta:** il server continua a partire per default in modalità `invite` con SMTP disattivato, così l'installazione privata in LAN rimane identica.
2. **Invariante Zero-Knowledge:** il server non conosce mai Master Password, `masterEncKey`, `vaultDEK` né `Recovery Key`. L'eventuale email serve esclusivamente a verificare l'indirizzo e recapitare token monouso di reset.
3. **Zero dipendenze Python esterne:** l'invio email usa solo la standard library di Python 3 (`smtplib`, `ssl`, `email.message`, `threading`).
4. **Sicurezza `PKT-14`:** intestazioni CSP/COOP/CSRF (`Origin` vs `Host` + `X-Pocketly-Client`), cookie `HttpOnly; SameSite=Strict; Secure`, HSTS abilitato **solo** sul template Nginx per dominio pubblico (mai su IP LAN con CA locale), nessuna PII nei log applicativi.

| Tema | Decisione confermata |
|---|---|
| **Registrazione aperta (`POCKETLY_REGISTRATION_MODE`)** | Valori ammessi: `invite` (default) o `open`. In modalità `open` non è richiesto un codice invito e ogni nuovo utente riceve sempre `role = 'member'` (mai `admin`); `max_users` opzionale protegge piccole VPS di beta (`403 registration_closed`). |
| **Email e verifica in modalità `open` (Fase 1 → Fase 2 futura)** | **Fase 1 (corrente):** con `open` + SMTP attivo l'email è **obbligatoria alla registrazione**, ma la verifica **non blocca** uso e sincronizzazione iniziale; `email_verified_at IS NOT NULL` è però richiesta per usare il reset password self-service via email (con promemoria discreto e rinvio in Impostazioni). **Evoluzione futura prevista:** il campo `users.email_verified_at` e `AccountUser.emailVerified` vengono già salvati e restituiti, così l'eventuale passaggio a verifica bloccante prima della sync richiederà solo una guardia lato sync/UI senza alcuna migrazione DB. |
| **Master Password dimenticata + Recovery Key persa** | **Zero-Knowledge puro (nessun reset/wipe remoto via email):** senza Master Password né `Recovery Key` (`PKLY-...`) i dati cifrati sul server restano inaccessibili; l'utente può esportare eventuali dati locali da un dispositivo già sbloccato e creare un nuovo account. |
| **Eliminazione account con vault condivisi (`DELETE /api/account`)** | Se l'utente è l'unico `owner` di un vault condiviso (`kind = 'shared'`) con almeno un altro membro, il server **blocca con `409 Conflict` (`sole_shared_vault_owner`)** indicando gli archivi da trasferire o chiudere prima. |
| **Infrastruttura pubblica** | VPS Linux con **Nginx + Let's Encrypt (Certbot)** e backup online consistente del database SQLite in modalità WAL via `systemd` timer. |

---

## 2. Architettura e Flussi Principali

### 2.1 Reset Password Self-Service (Zero-Knowledge)

L'email sostituisce soltanto la consegna manuale del `resetToken` da parte dell'amministratore: per ri-cifrare i propri dati la `Recovery Key` salvata dall'utente resta indispensabile.

```mermaid
sequenceDiagram
    participant U as Browser Utente
    participant S as server/main.py + server/auth.py
    participant M as server/mailer.py (SMTP)

    U->>S: POST /api/auth/request-reset { identifier }
    Note over S: Rate limit (IP + identifier)<br/>Anti-enumerazione: risponde sempre 200 OK
    Note over S: Invia solo se utente attivo ed email_verified_at valorizzato
    S->>M: Invia resetToken monouso (TTL 30 min)
    S-->>U: 200 { ok: true }
    U->>S: POST /api/auth/recovery-blob { username, resetToken }
    S-->>U: 200 { encryptedRecoveryBlob, vaults }
    Note over U: Decifra privateKey + vaultDEK in locale con<br/>Recovery Key (PKLY-...) e ri-cifra con nuova Master Password
    U->>S: POST /api/auth/recover { username, resetToken, newAuthKey, vaultDeks, ... }
    S-->>U: 200 AuthSessionPayload + Set-Cookie HttpOnly
```

### 2.2 Eliminazione Account Self-Service (`DELETE /api/account`)

Eliminare solo la riga in `users` lascerebbe orfani i vault personali (perché `vaults.created_by` ha `ON DELETE SET NULL` in [`server/db.py`](../../server/db.py)), mantenendo blob cifrati in `sync_state` e `sync_history`. La rimozione avviene in una singola transazione atomica:

```mermaid
sequenceDiagram
    participant U as Browser Utente
    participant S as server/main.py + server/auth.py
    participant DB as SQLite WAL (BEGIN IMMEDIATE)

    U->>S: DELETE /api/account { currentAuthKey }<br/>Bearer + X-Pocketly-Client: 1 + Origin == Host
    S->>DB: Verifica currentAuthKey (scrypt)
    S->>DB: Verifica vault condivisi con unico owner ed altri membri
    alt Unico owner con altri membri
        S-->>U: 409 { error: "sole_shared_vault_owner", vaults: [...] }
    else Eliminabile
        S->>DB: DELETE vaults dove utente è unico membro (cascade sync/push/invites)
        S->>DB: DELETE FROM push_devices WHERE user_id = ?
        S->>DB: Revoca immediata session_id in RAM + DELETE FROM users
        S-->>U: 200 { ok: true } + Clear pocketly_refresh Cookie
        Note over U: Scollega sync-config + sessione RAM;<br/>se richiesto dall'utente, svuota anche i dati locali
    end
```

---

## 3. Specifiche Tecniche per Sotto-Task

### PKT-29.1 — Backend: SQLite v2, Mailer SMTP stdlib, Modalità `open` ed Eliminazione Account

1. **Migrazione SQLite `SCHEMA_VERSION = 1 → 2` in [`server/db.py`](../../server/db.py):**
   - Aggiungere un passaggio di migrazione idempotente `_migrate_schema_unlocked(conn)` in `Database._init_schema()` quando `schema_version < 2`:
     - `ALTER TABLE users ADD COLUMN email TEXT;` (normalizzata lowercase)
     - `ALTER TABLE users ADD COLUMN email_hash TEXT;` (SHA-256 hex dell'email normalizzata per lookup indicizzati)
     - `ALTER TABLE users ADD COLUMN email_verified_at TEXT;`
     - `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_hash ON users(email_hash) WHERE email_hash IS NOT NULL;`
     - Nuova tabella `email_verifications` (`id`, `user_id` FK `ON DELETE CASCADE`, `email`, `token_hash` `UNIQUE`, `expires_at`, `used_at`, `created_at`) con indice su `user_id`.
     - Aggiornare `schema_meta.schema_version` a `'2'`.
   - Preservare integralmente tutti i dati v1 esistenti senza alcuna perdita.

2. **Modulo SMTP stdlib (`[NEW] server/mailer.py`):**
   - Basato esclusivamente su `smtplib`, `ssl`, `email.message.EmailMessage` e `threading` (zero pacchetti esterni).
   - Configurazione via `SmtpConfig` da variabili ambiente:
     - `POCKETLY_SMTP_HOST` (se assente, `emailEnabled = False`)
     - `POCKETLY_SMTP_PORT` (default `587` per `starttls`, `465` per `ssl`)
     - `POCKETLY_SMTP_SECURITY` (`starttls` | `ssl`, default `starttls`; mai invio in chiaro senza TLS)
     - `POCKETLY_SMTP_USER`, `POCKETLY_SMTP_PASS`, `POCKETLY_SMTP_FROM`
     - `POCKETLY_SMTP_TIMEOUT` (default `10` s)
   - Protocollo `Mailer` con implementazioni `SmtpMailer` e `NullMailer` (facilmente sostituibili nei test `unittest`).
   - Template plain-text localizzati `it`/`en` (secondo `Accept-Language`, default `it`) per:
     - verifica email (link/codice monouso valido 24h);
     - reset Master Password (token monouso valido 30 min + promemoria esplicito che occorre la `Recovery Key`).
   - **Privacy nei log:** in caso di errore SMTP loggare solo tipo di eccezione e codice di errore, **mai** indirizzi email, token o credenziali.

3. **Motore auth e nuovi endpoint ([`server/auth.py`](../../server/auth.py) e [`server/main.py`](../../server/main.py)):**
   - Nuove opzioni su `AuthService` lette da ambiente in `server/main.py`: `POCKETLY_REGISTRATION_MODE` (`invite` | `open`, default `invite`), `POCKETLY_MAX_USERS`, `POCKETLY_EMAIL_REQUIRED` (automaticamente `True` di default quando `open` + SMTP attivo), `POCKETLY_PUBLIC_URL`.
   - Validatore `normalize_email(raw)` (lunghezza ≤ 254, formato RFC base, blocco `\r`/`\n` anti header-injection).
   - `AuthService.register`:
     - In `invite`: comportamento invariato (invito obbligatorio, `email` facoltativa).
     - In `open`: invito facoltativo; se assente l'utente riceve sempre `role = 'member'`; controllo `max_users` (`403 registration_closed`); unicità email su `email_hash` (`409 email_taken`); creazione record `email_verifications` e invio email se `mailer` attivo.
   - Nuovi metodi in `AuthService`:
     - `request_password_reset(identifier, ip, locale)`: accetta `username` o `email`, applica rate-limiter dedicato (`3` / `900s` per IP e `identifier`), genera `password_resets` (TTL 30 min, revocando i precedenti pendenti) e invia via `mailer` **solo** se l'utente è attivo e ha `email_verified_at IS NOT NULL`; risponde sempre `200 { ok: true }` per anti-enumerazione.
     - `verify_email(token)`: valida `token_hash` non scaduto e non usato, marca `used_at` e aggiorna `users.email_verified_at` (e `users.email` se cambio email).
     - `resend_email_verification(claims, locale)`: rate-limit `3` / `3600s` per `user_id`, invalida token pendenti e reinvia.
     - `update_email(claims, current_auth_key, new_email, locale)`: verifica `currentAuthKey` (`verify_auth_key`), salva nuova email non verificata e invia verifica (o la rimuove se vuota e `email_required=False`).
     - `delete_account(claims, current_auth_key)`: verifica `currentAuthKey`, blocca `409 sole_shared_vault_owner` se unico `owner` con altri membri, rimuove i vault dove è unico membro, pulisce `push_devices`, revoca tutte le `sessions` in RAM (`_cache_revoked`), esegue `DELETE FROM users` e restituisce cookie `pocketly_refresh` azzerato (`format_clear_refresh_cookie`).
   - Rate-limiter aggiuntivo sulle registrazioni (`register_limiter`: `5` / `3600s` per IP).
   - Nuovi endpoint e capability:
     - `GET /api/health` arricchito con `registrationMode`, `emailEnabled`, `emailRequired`;
     - `POST /api/auth/request-reset` (pubblico);
     - `POST /api/auth/verify-email` (pubblico con `{ token }` nel body JSON POST, mai token in query string nei log HTTP);
     - `POST /api/account/resend-verification` (Bearer + CSRF);
     - `PUT /api/account/email` (Bearer + CSRF + `currentAuthKey`);
     - `DELETE /api/account` (Bearer + CSRF + `currentAuthKey`).

---

### PKT-29.2 — Frontend: UI, Store e Traduzioni `it`/`en`

1. **Client API ([`src/services/auth/api.ts`](../../src/services/auth/api.ts)):**
   - Estendere `ServerHealthInfo` (`registrationMode`, `emailEnabled`, `emailRequired` con fallback sicuri `'invite'`, `false`, `false` per server precedenti), `AccountUser` (`email?`, `emailVerified?`) e `RegisterPayload` (`inviteCode?`, `email?`).
   - Aggiungere `requestPasswordReset`, `verifyEmail`, `resendEmailVerification`, `updateEmail` e `deleteAccount`.
2. **Store (`useAuthStore` in [`src/stores/auth.ts`](../../src/stores/auth.ts)):**
   - Esporre le capability di `getHealth()` (`registrationMode`, `emailEnabled`, `emailRequired`).
   - Aggiornare `registerAccount` per registrazione senza invito e invio `email`.
   - Aggiungere `requestPasswordReset`, `verifyEmail`, `resendEmailVerification`, `updateAccountEmail` e `deleteAccount(currentPassword, { wipeLocalData })` (deriva `authKey` con `deriveAccountKeys`, chiama `DELETE /api/account`, scollega `sync` su tutti i vault / azzera stato RAM, e se `wipeLocalData === true` ripulisce dati finanziari locali e blocco `localVault`).
3. **Schermate Account ([`AccountAuthPanel.vue`](../../src/components/settings/AccountAuthPanel.vue) e [`AccountManageSection.vue`](../../src/components/settings/AccountManageSection.vue)):**
   - **Registrati:** in modalità `open` salta lo Step 1 del codice invito e mostra modulo unico `username` + `email` (obbligatoria se `emailRequired`, opzionale/nascosta se SMTP spento) + `Master Password` ≥ 12 caratteri con contratto password manager invariato. In modalità `invite`, se presente `?invite=<code>` nell'URL, pre-compila lo Step 1 e pulisce subito la barra indirizzi con `window.history.replaceState`.
   - **Recupera:** se `emailEnabled`, mostra in cima il blocco compatto per richiedere il codice di reset via email (con messaggio neutro anti-enumerazione e avviso esplicito che servirà comunque la `Recovery Key`).
   - **Verifica email da link:** gestisce `?verifyEmail=<token>`, invia via `POST /api/auth/verify-email` e pulisce subito l'URL con `replaceState`.
   - **Gestione email e Zona pericolosa (`AccountManageSection.vue`):** badge `Verificata` / `In attesa di verifica`, tasto *Invia di nuovo*, cambio email con Master Password; sezione *Elimina account* con modale `BaseModal` di conferma (link rapido a export backup JSON, `Master Password attuale`, checkbox *"Cancella anche i dati salvati su questo dispositivo"* spenta di default, gestione esplicita `409 sole_shared_vault_owner`).
   - Solo gettoni semantici di [`src/style.css`](../../src/style.css) (es. `text-negative`, `bg-negative-soft`, `bg-negative-fill`, `text-ink-2`) verificati su tutte le 6 combinazioni `ios | android | desktop × light | dark`.
4. **Traduzioni ([`src/i18n/it.ts`](../../src/i18n/it.ts) e [`src/i18n/en.ts`](../../src/i18n/en.ts)):**
   - Tutte le nuove chiavi `account.*` allineate fra `it` ed `en` senza `@` letterale nei template `vue-i18n` (verificato dal test esaustivo in [`src/utils/authUi.test.ts`](../../src/utils/authUi.test.ts)).

---

### PKT-29.3 — Deploy Dominio HTTPS, CLI `smtp-test` e Backup Automatico SQLite WAL

1. **Template Nginx per dominio pubblico (`[NEW] deploy/proxmox/nginx/pocketly-domain.conf`):**
   - Server `80` con `location ^~ /.well-known/acme-challenge/` per Certbot/Let's Encrypt e redirect `301 https://$host$request_uri;` (nessuna route `/ca.crt`, a differenza di [`pocketly.conf`](../../deploy/proxmox/nginx/pocketly.conf)).
   - Server `443 ssl http2` con certificati `/etc/letsencrypt/live/@DOMAIN@/{fullchain,privkey}.pem` e **HSTS attivo** (`Strict-Transport-Security "max-age=31536000; includeSubDomains" always;`), ripetuto insieme a tutte le intestazioni `PKT-14` (`CSP`, `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`, `COOP`) in ogni `location` che usa `add_header`.
   - `location /api/` con `proxy_pass http://127.0.0.1:8787;`, `proxy_set_header Host $http_host;`, `proxy_set_header X-Real-IP $remote_addr;` e `Cache-Control: no-store`.
   - Su dominio pubblico HTTPS, WebAuthn PRF (`isIpHostname(hostname) === false`) si attiva automaticamente.
2. **CLI di test SMTP ([`server/cli.py`](../../server/cli.py)):**
   - Nuovo sottocomando `smtp-test <destinatario>` per verificare dal terminale del server il corretto invio email con le variabili in `/etc/pocketly/sync.env`.
3. **Backup automatico SQLite WAL (`[NEW] deploy/proxmox/backup-db.sh`, `pocketly-backup.service`, `pocketly-backup.timer`):**
   - Eseguito come utente `pocketly` usando Python 3 `sqlite3.Connection.backup()` (sicuro a caldo su WAL attivo), `PRAGMA quick_check` prima della compressione `.db.gz`, `umask 077` (`0600`) in `/var/backups/pocketly/` e pruning automatico dopo retention configurabile (default `14` giorni).
   - Timer giornaliero `systemd` (`OnCalendar=*-*-* 03:30:00`, `RandomizedDelaySec=15m`, `Persistent=true`).
4. **Installazione e documentazione deploy ([`install-sync.sh`](../../deploy/proxmox/install-sync.sh), [`deploy/proxmox/README.md`](../../deploy/proxmox/README.md), [`deploy.md`](deploy.md), [`backend.md`](backend.md), [`autenticazione.md`](autenticazione.md), [`sicurezza.md`](sicurezza.md), [`mappa-codice.md`](../riferimento/mappa-codice.md)):**
   - Variabili `POCKETLY_REGISTRATION_MODE`, `POCKETLY_MAX_USERS`, `POCKETLY_PUBLIC_URL` e `POCKETLY_SMTP_*` documentate (commentate di default) in `/etc/pocketly/sync.env`.
   - Sezione guida completa per VPS pubblica con Certbot, attivazione `pocketly-domain.conf`, `smtp-test` e timer `pocketly-backup.timer`.

---

## 4. Piano di Verifica

### Verifiche Automatiche
- `npm run test:server`:
  - migrazione automatica `v1 → v2` senza perdita dati;
  - registrazione `invite` vs `open` (`role='member'`, `POCKETLY_MAX_USERS`, unicità `email_hash`, `normalize_email`);
  - stub `Mailer` in memoria (`verify-email`, `request-reset`, assenza PII nei log);
  - anti-enumerazione `POST /api/auth/request-reset` (`200` costante, blocco invio su email non verificata, rate limiting);
  - `POST /api/auth/verify-email` valido / scaduto / riutilizzato;
  - `DELETE /api/account` (`401` credenziali errate, `403` CSRF, `409 sole_shared_vault_owner`, cancellazione vault solitari + push + revoca RAM sessioni + clear cookie).
- `npm run test`: test client in `src/services/auth/api.test.ts`, `src/stores/auth.test.ts`, compilazione esaustiva chiavi `vue-i18n` in [`src/utils/authUi.test.ts`](../../src/utils/authUi.test.ts).
- `npm run typecheck`, `npm run build`, `npm run docs:check` e `bash -n` sugli script di deploy.

### Verifiche Manuali (UAT)
1. **Ambiente locale (`open` mode + Mailpit/SMTP locale):** registrazione senza invito → verifica email da `?verifyEmail=...` → reset password via email con `Recovery Key` → eliminazione account con wipe locale OFF e ON → verifica visiva sulle 6 combinazioni `ios | android | desktop × light | dark`.
2. **Staging/VPS su dominio HTTPS:** `curl -sI` (verifica HSTS, CSP, COOP, assenza `/ca.crt`), registrazione + sync + WebAuthn PRF su smartphone, backup online a caldo e `quick_check` del `.db` ripristinato.
