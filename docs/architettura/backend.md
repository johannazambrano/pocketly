---
source-files:
  - server/main.py
  - server/db.py
  - server/auth.py
  - server/cli.py
  - server/webpush.py
  - server/test_main.py
  - server/test_db.py
  - server/test_auth.py
verified: 2026-12-23
---

# Architettura Backend

Il backend di Pocketly è progettato per essere estremamente leggero, sicuro e privo di dipendenze esterne.

---

## 1. Filosofia: Zero-Dependency Python

Il server è implementato interamente in **Python 3** (3.9 o successivo) utilizzando esclusivamente i moduli della libreria standard (`http.server`, `sqlite3`, `urllib`, `ipaddress`, `hashlib`, `hmac`, `secrets`, `threading`, `json`, `pathlib`, `argparse`, `http.cookies`). Non richiede pacchetti `pip` o ambienti virtuali.

Componenti principali:
- [`server/main.py`](../../server/main.py): server HTTP multithread con router REST v2 e dual-mode `legacy`/`accounts`, gestione sync multi-vault (`Store`), rate limiting (`Failures`, `DualRateLimiter`) e worker di dispatch delle notifiche (`PushStore`).
- [`server/db.py`](../../server/db.py): gestore connessioni SQLite WAL multi-tenant (`Database`, schema `pocketly.db`, transazioni `BEGIN IMMEDIATE` serializzate intra-processo, migrazione zero-data-loss da JSON legacy).
- [`server/auth.py`](../../server/auth.py): motore di autenticazione Zero-Knowledge (`AuthService` con `scrypt`, salt sintetico anti-enumerazione, access token HMAC con cache revoca immediata, refresh rotation in cookie `HttpOnly` con revoca dell'intera `token_family` su reuse, protezione CSRF su `Origin` vs `Host` + `X-Pocketly-Client`, `DualRateLimiter`).
- [`server/cli.py`](../../server/cli.py): interfaccia a riga di comando per il bootstrap dell'amministratore e la gestione di inviti e reset (`--create-invite [--admin]`, `--list-invites`, `--revoke-invite`, `--create-reset`), invocabile anche passando gli argomenti direttamente a `server/main.py`.
- [`server/webpush.py`](../../server/webpush.py): crittografia Web Push RFC 8291 e RFC 8292. Implementa in puro Python curve ellittiche P-256 (NIST P-256 / secp256r1), firma ECDSA SHA-256 per token VAPID e validazione dei pacchetti cifrati `aes128gcm`.
- [`server/test_main.py`](../../server/test_main.py), [`server/test_db.py`](../../server/test_db.py) e [`server/test_auth.py`](../../server/test_auth.py): suite completa di test unitari eseguibile con `npm run test:server` su Windows, macOS e Linux (`node scripts/python.mjs -m unittest discover -s server`).

Configurazione via variabili d'ambiente: `POCKETLY_SYNC_KEY` (legacy o transizione; opzionale quando `POCKETLY_TOKEN_SECRET` è impostata o esistono già utenti), `POCKETLY_TOKEN_SECRET` (almeno 32 caratteri, opzionale con fallback generato/persistito in `schema_meta`), `POCKETLY_HOST` (default `127.0.0.1`), `POCKETLY_PORT` (default `8787`), `POCKETLY_DATA_DIR` (default `/var/lib/pocketly`), `POCKETLY_VAPID_SUBJECT`.

---

## 2. Specifiche API REST (v2 e Dual-Mode Legacy)

Tutti gli endpoint risiedono sotto il prefisso `/api/`. Il backend opera in modalità transitoria **dual-mode**:
- Finché `users` è vuota e `POCKETLY_SYNC_KEY` è presente, `/api/health` espone `authMode: "legacy"` e le rotte v1 (`/api/sync`, `/api/push/*`) restano attive (`Bearer <POCKETLY_SYNC_KEY>`, verificata con `hmac.compare_digest`).
- Appena si registra il primo utente (o senza `POCKETLY_SYNC_KEY`), `/api/health` passa a `authMode: "accounts"`, tutte le rotte legacy rispondono **`410 Gone`** e gli endpoint v2 usano Access Token brevi (`Authorization: Bearer <accessToken>`, 15 min) + cookie `HttpOnly; Secure; SameSite=Strict; Path=/api/auth` (`pocketly_refresh`, 30 giorni sliding).

### Tabella degli Endpoint

| Metodo | Path | Auth | Descrizione |
|---|---|---|---|
| `GET` | `/api/health` | Pubblico | `{"service": "pocketly-sync", "api": 2, "authMode": "accounts" \| "legacy"}` |
| `POST` | `/api/auth/params` | Pubblico | Parametri KDF (`kdf`, `iterations`, `salt`) anti-enumerazione per `username` |
| `POST` | `/api/auth/register` | Codice invito | Crea utente, vault personale e prima sessione (`201` + `Set-Cookie`) |
| `POST` | `/api/auth/login` | Credenziali | Verifica `authKey` (`scrypt`), emette `accessToken` + cookie `HttpOnly` |
| `POST` | `/api/auth/refresh` | Cookie + CSRF | Ruota refresh token (rileva reuse revocando la `token_family`), richiede `X-Pocketly-Client: 1` e `Origin == Host` |
| `POST` | `/api/auth/logout` | Cookie + CSRF / Bearer | Revoca sessione/famiglia e azzera cookie `pocketly_refresh` |
| `POST` | `/api/auth/change-password` | Bearer | Aggiorna atomicamente KDF, `auth_verifier`, `encrypted_private_key` e `wrapped_dek` (`revokeOtherSessions` opzionale) |
| `POST` | `/api/auth/recover/blob` | Reset token | Restituisce `encryptedRecoveryBlob` e lista vault (con `wrappedDek`) senza consumare il token |
| `POST` | `/api/auth/recover` | Reset token | Ripristina accesso con Recovery Key, revoca vecchie sessioni e crea nuova sessione |
| `GET` | `/api/sessions` | Bearer | Elenco sessioni attive del profilo |
| `DELETE` | `/api/sessions/{id}` | Bearer | Revoca immediata sessione (RAM + DB) e rimozione `push_devices` del dispositivo |
| `GET` / `POST` / `DELETE` | `/api/admin/invites` | Bearer (`admin`) | Lista, creazione e revoca (`DELETE .../invites/{id}`) inviti monouso |
| `POST` | `/api/admin/password-resets` | Bearer (`admin`) | Emissione token di reset monouso per utente |
| `GET` / `POST` | `/api/vaults` | Bearer | Elenco vault accessibili e creazione nuovo vault (`id` UUID facoltativo scelto dal client, 409 `vault_exists`) |
| `GET` | `/api/users/{username}/public-key` | Bearer | Chiave pubblica ECDH P-256 SPKI di un utente per condivisione vault |
| `GET` | `/api/vaults/{vaultId}/members` | Bearer (membro) | Elenco membri (`publicKey`, `role`, `keyVersion`) e inviti in attesa (solo `owner`) |
| `POST` | `/api/vaults/{vaultId}/invites` | Bearer (`owner`) | Crea invito su vault condiviso con `ephemeralPub`, `wrappedDek` ECDH e `keyVersion` |
| `GET` | `/api/vault-invites` | Bearer | Elenco inviti vault pendenti ricevuti dall'utente corrente (filtrati sulla `key_version` attuale) |
| `POST` | `/api/vaults/{vaultId}/invites/{id}/accept` | Bearer (invitato) | Accetta invito con `wrappedDek` ri-cifrato sotto `masterEncKey` e aggiunge `editor` |
| `POST` / `DELETE` | `/api/vaults/{vaultId}/invites/{id}/decline\|revoke` | Bearer | Rifiuta (`decline`, invitato) o revoca (`revoke` o `DELETE .../invites/{id}`, `owner`) un invito pendente |
| `DELETE` | `/api/vaults/{vaultId}/members/{userId}` | Bearer (`owner`) | Rimuove `editor` (e relativi `push_devices`), revoca inviti pendenti, incrementa `key_version` e aggiorna `wrapped_dek` per i soli membri rimanenti; con `snapshot` ricifrato nella stessa transazione. Rimozioni e revoche rispondono solo a `DELETE` |
| `GET` / `PUT` | `/api/vaults/{vaultId}/sync` | Bearer (membro) | Sync cifrata E2E v1/v2 (`compression: 'gzip'` opzionale, controllo `keyVersion`) con `ETag`/`304` e `409 Conflict` |
| `GET` | `/api/vaults/{vaultId}/push/config` | Bearer (membro) | Chiave pubblica VAPID e dispositivi del solo `vaultId` |
| `PUT` / `DELETE` | `/api/vaults/{vaultId}/push/subscription` | Bearer (membro) | Registra o rimuove sottoscrizione Web Push del dispositivo nel vault (endpoint `https` pubblici) |
| `PUT` | `/api/vaults/{vaultId}/push/schedule` | Bearer (membro) | Pianificazione promemoria cifrati `aes128gcm` del vault |
| `POST` | `/api/vaults/{vaultId}/push/test` | Bearer (membro) | Notifica di prova su un dispositivo del vault (`describe_test_result`) |
| `GET` / `PUT` | `/api/sync` *(legacy)* | Bearer legacy | Attivo in `authMode: "legacy"`; risponde `410 Gone` in modalità `accounts` |
| `GET` / `PUT` / `POST` / `DELETE` | `/api/push/*` *(legacy)* | Bearer legacy | Attivo in `authMode: "legacy"`; risponde `410 Gone` in modalità `accounts` |

Gli errori delle API account hanno la forma `{ "error": "<codice>", "message": "<testo>" }`: il client (`parseErrorResponse`) decide in base al codice, mai al testo.

---

## 3. Persistenza SQLite WAL e Migrazione Legacy (`PKT-25.4`)

I dati sono conservati nel database SQLite [`pocketly.db`](../../server/db.py) dentro la cartella indicata da `POCKETLY_DATA_DIR` (default: `/var/lib/pocketly`), aperto con `PRAGMA journal_mode=WAL`, `PRAGMA foreign_keys=ON` e `PRAGMA busy_timeout=5000`:
- **Schema multi-tenant (`Database`):** comprende `schema_meta`, le tabelle auth/sessioni (`users`, `invites`, `password_resets`, `sessions`), gli archivi (`vaults`, `vault_members`, `vault_invites`, con il vault predefinito `LEGACY_VAULT_ID = 'legacy-default'` per la compatibilità v1), la sincronizzazione per vault (`sync_state`, `sync_history` con retention per vault alle ultime `HISTORY_KEEP = 30` versioni) e il sistema Web Push per vault (`push_meta` con chiave VAPID, `push_devices` fino a `MAX_PUSH_DEVICES = 16` per vault, `push_schedule` fino a `MAX_PUSH_SCHEDULE = 5000` per vault con indice `idx_push_schedule_fire_at`, `push_sent` con retention `SENT_RETENTION_SECONDS`).
- **Transazioni ACID e concorrenza:** `Database.transaction()` acquisisce un lock intra-processo (`_write_lock`) ed esegue `BEGIN IMMEDIATE` / `COMMIT` (con `ROLLBACK` su errore), mantenendo letture WAL concorrenti senza bloccare le invocazioni HTTP o il dispatch verso i gateway Web Push esterni.
- **Migrazione automatica zero-data-loss:** al primo avvio con file legacy preesistenti (`migrate_legacy_sync` e `migrate_legacy_push`), i dati di `current.json`, `history/v*.json` e `push.json` (inclusa la coppia VAPID esistente) vengono importati in modo atomico e idempotente dentro `LEGACY_VAULT_ID`. I file originali non vengono mai cancellati: vengono archiviati solo dopo il commit rispettivamente in `current.json.migrated`, `history-legacy/` e `push.json.migrated`.

### Resilienza e Tolleranza ai Guasti (`PushDataError`)
Se un file legacy `push.json` ancora presente su disco dovesse risultare illeggibile, troncato o con struttura VAPID incompleta, il server non blocca l'intero avvio né sovrascrive o rinomina il file: solleva `PushDataError` in fase di inizializzazione delle notifiche e continua a servire normalmente `/api/sync`. Finché il file non viene sistemato, tutte le rotte `/api/push/*` rispondono con `503 Service Unavailable`.

---

## 4. Rate Limiting, Protezione Brute Force e Privacy Log

Il server implementa sia `Failures` (per gli endpoint legacy per IP) sia `DualRateLimiter` (in `server/auth.py`, per gli endpoint auth a doppio asse IP + `username`):
- Soglia di errore: 10 tentativi falliti (`MAX_FAILURES = 10`) su finestra scorrevole di 15 minuti (`FAILURE_WINDOW_SECONDS = 900`).
- Per il solo `username` (qualsiasi IP) la soglia è dieci volte più alta (`USERNAME_FACTOR`, 100): chi conosce uno username non deve poterne chiudere fuori il proprietario con pochi tentativi. Le registrazioni fallite contano solo per IP.
- Pruning automatico in memoria quando le chiavi superano la soglia (`256`), rimuovendo gli ingressi scaduti.
- `X-Real-IP` viene considerato affidabile solo se la connessione proviene da loopback (`127.0.0.1` o `::1`).
- `Handler.log_message` sanitizza query string e percorsi `/api/users/<redacted>` così username, token, cookie, codici invito e payload non compaiono nei log.

---

## 5. Thread di Dispatch Web Push

Al momento dell'avvio del server viene avviato un thread daemon in background:
- Si sveglia ogni 30 secondi (`DISPATCH_INTERVAL_SECONDS = 30.0`).
- Controlla la tabella indicizzata `push_schedule` (`idx_push_schedule_fire_at`) alla ricerca di notifiche con `fireAt <= now`; quelle scadute da più di 24 ore (`PUSH_RETRY_WINDOW_SECONDS`) vengono scartate.
- Se trova notifiche mature, costruisce la richiesta HTTP RFC 8292 con l'header `Authorization: vapid t=..., k=...` firmato con la chiave privata VAPID del server.
- Inoltra il payload al gateway Web Push del browser (es. Google FCM, Apple Push, Mozilla Autopush).
- Se il gateway risponde con `404 Not Found` o `410 Gone` (il dispositivo ha revocato il permesso o disinstallato l'app), il server cancella automaticamente la sottoscrizione del dispositivo per evitare sprechi di risorse.
- All'avvio viene verificato il mittente `POCKETLY_VAPID_SUBJECT` tramite `vapid_subject_problem`: se l'indirizzo usa suffissi non pubblici (es. `.local`, `.lan`, `localhost`), il server emette un warning esplicito per prevenire rifiuti 403 da parte dei servizi push di Apple.
- Validazione anti-SSRF: la funzione `valid_endpoint` in [`server/webpush.py`](../../server/webpush.py) blocca qualsiasi tentativo di registrare endpoint push verso indirizzi IP privati o host non pubblici (`_public_host`), impedendo che client autenticati usino il server come proxy per sonde di rete interna. Dal `PKT-14` accetta solo `https` (niente più eccezione per `http://127.0.0.1` e `localhost`) e `send_web_push` non segue i redirect (`_NoRedirect`); nei log compare solo il nome del servizio (`endpoint_host`), mai l'indirizzo completo. Vedi [Analisi di Sicurezza](sicurezza.md).
- Invalidazione schedulazione su cambio chiavi: se un dispositivo rinnova le chiavi Web Push (`p256dh`/`auth`), il server rimuove le voci precedentemente pianificate cifrate con le vecchie chiavi, in attesa del nuovo scadenzario aggiornato inviato dal client.
