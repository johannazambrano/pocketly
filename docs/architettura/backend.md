---
source-files:
  - server/main.py
  - server/db.py
  - server/webpush.py
  - server/test_main.py
  - server/test_db.py
verified: 2026-12-01
---

# Architettura Backend

Il backend di Pocketly è progettato per essere estremamente leggero, sicuro e privo di dipendenze esterne.

---

## 1. Filosofia: Zero-Dependency Python

Il server è implementato interamente in **Python 3** (3.9 o successivo) utilizzando esclusivamente i moduli della libreria standard (`http.server`, `sqlite3`, `urllib`, `ipaddress`, `hashlib`, `hmac`, `secrets`, `threading`, `json`, `pathlib`). Non richiede pacchetti `pip` o ambienti virtuali.

Componenti principali:
- [`server/main.py`](../../server/main.py): server HTTP multithread con router REST, gestione sync multi-vault (`Store`), rate limiting contro attacchi a forza bruta (`Failures`) e worker di dispatch delle notifiche (`PushStore`).
- [`server/db.py`](../../server/db.py): gestore connessioni SQLite WAL multi-tenant (`Database`, schema `pocketly.db`, transazioni `BEGIN IMMEDIATE` serializzate intra-processo, migrazione zero-data-loss da JSON legacy).
- [`server/webpush.py`](../../server/webpush.py): crittografia Web Push RFC 8291 e RFC 8292. Implementa in puro Python curve ellittiche P-256 (NIST P-256 / secp256r1), firma ECDSA SHA-256 per token VAPID e validazione dei pacchetti cifrati `aes128gcm`.
- [`server/test_main.py`](../../server/test_main.py) e [`server/test_db.py`](../../server/test_db.py): suite completa di test unitari eseguibile con `npm run test:server` su Windows, macOS e Linux (`node scripts/python.mjs -m unittest discover -s server`).

Il server non accetta argomenti da riga di comando: si configura con variabili d'ambiente (`POCKETLY_SYNC_KEY` obbligatoria, almeno 32 caratteri, altrimenti esce con codice 2; `POCKETLY_HOST` default `127.0.0.1`; `POCKETLY_PORT` default `8787`; `POCKETLY_DATA_DIR` default `/var/lib/pocketly`; `POCKETLY_VAPID_SUBJECT`).

---

## 2. Specifiche API REST

Tutti gli endpoint risiedono sotto il prefisso `/api/`. L'autenticazione richiede l'header:
```http
Authorization: Bearer <CHIAVE_DI_ACCESSO>
```
La chiave di accesso viene verificata mediante confronto a tempo costante (`hmac.compare_digest`).

### Tabella degli Endpoint

| Metodo | Path | Autenticato | Descrizione |
|---|---|---|---|
| `GET` | `/api/health` | No | Health check, restituisce `{"service": "pocketly-sync", "api": 1}` |
| `GET` | `/api/sync` | Sì | Restituisce il blob cifrato salvato e l'ETag della versione. Supporta `If-None-Match`. |
| `PUT` | `/api/sync` | Sì | Scrive un nuovo blob cifrato tramite payload JSON `{"baseVersion": n, "payload": {...}}`. Ritorna `200` con la nuova versione o `409 Conflict` se `baseVersion` non è allineata all'ultima versione remota. |
| `GET` | `/api/push/config` | Sì | Restituisce la chiave pubblica VAPID del server e la lista dei dispositivi registrati. |
| `PUT` | `/api/push/subscription` | Sì | Registra o aggiorna la sottoscrizione Web Push di un dispositivo (`deviceId`, `endpoint`, chiavi `p256dh` e `auth`). |
| `DELETE`| `/api/push/subscription` | Sì | Rimuove un dispositivo registrato (e le sue voci in calendario); il `deviceId` arriva nel corpo JSON `{"deviceId": "..."}`. |
| `PUT` | `/api/push/schedule` | Sì | Carica la pianificazione delle notifiche cifrate per i dispositivi (`items: [{id, deviceId, fireAt, payload}]` in `aes128gcm`). |
| `POST`| `/api/push/test` | Sì | Invia una notifica di prova immediata a un dispositivo specificato. Risponde `200` con `{"status": <codice del servizio push>}`; se l'invio fallisce aggiunge `reason` (il campo `reason` del JSON del servizio, es. `BadJwtToken`, o il testo accorciato) e `service` (host dell'endpoint), con `status` 0 se il servizio non è stato raggiunto (`describe_test_result`). `404` se il dispositivo non è registrato. |

---

## 3. Persistenza SQLite WAL e Migrazione Legacy (`PKT-25.4`)

I dati sono conservati nel database SQLite [`pocketly.db`](../../server/db.py) dentro la cartella indicata da `POCKETLY_DATA_DIR` (default: `/var/lib/pocketly`), aperto con `PRAGMA journal_mode=WAL`, `PRAGMA foreign_keys=ON` e `PRAGMA busy_timeout=5000`:
- **Schema multi-tenant (`Database`):** comprende `schema_meta`, le tabelle auth/sessioni (`users`, `invites`, `password_resets`, `sessions`), gli archivi (`vaults`, `vault_members`, `vault_invites`, con il vault predefinito `LEGACY_VAULT_ID = 'legacy-default'` per la compatibilità v1), la sincronizzazione per vault (`sync_state`, `sync_history` con retention per vault alle ultime `HISTORY_KEEP = 30` versioni) e il sistema Web Push per vault (`push_meta` con chiave VAPID, `push_devices` fino a `MAX_PUSH_DEVICES = 16` per vault, `push_schedule` fino a `MAX_PUSH_SCHEDULE = 5000` per vault con indice `idx_push_schedule_fire_at`, `push_sent` con retention `SENT_RETENTION_SECONDS`).
- **Transazioni ACID e concorrenza:** `Database.transaction()` acquisisce un lock intra-processo (`_write_lock`) ed esegue `BEGIN IMMEDIATE` / `COMMIT` (con `ROLLBACK` su errore), mantenendo letture WAL concorrenti senza bloccare le invocazioni HTTP o il dispatch verso i gateway Web Push esterni.
- **Migrazione automatica zero-data-loss:** al primo avvio con file legacy preesistenti (`migrate_legacy_sync` e `migrate_legacy_push`), i dati di `current.json`, `history/v*.json` e `push.json` (inclusa la coppia VAPID esistente) vengono importati in modo atomico e idempotente dentro `LEGACY_VAULT_ID`. I file originali non vengono mai cancellati: vengono archiviati solo dopo il commit rispettivamente in `current.json.migrated`, `history-legacy/` e `push.json.migrated`.

### Resilienza e Tolleranza ai Guasti (`PushDataError`)
Se un file legacy `push.json` ancora presente su disco dovesse risultare illeggibile, troncato o con struttura VAPID incompleta, il server non blocca l'intero avvio né sovrascrive o rinomina il file: solleva `PushDataError` in fase di inizializzazione delle notifiche e continua a servire normalmente `/api/sync`. Finché il file non viene sistemato, tutte le rotte `/api/push/*` rispondono con `503 Service Unavailable`.

---

## 4. Rate Limiting e Protezione Brute Force

Il server implementa una tabella in memoria (classe `Failures`) dei tentativi di accesso falliti indicizzata per IP sorgente, a finestra scorrevole:
- Soglia di errore: 10 tentativi falliti (`MAX_FAILURES = 10`).
- Finestra: 15 minuti (`FAILURE_WINDOW_SECONDS = 900`); contano solo i fallimenti degli ultimi 15 minuti, quelli più vecchi decadono da soli.
- Raggiunta la soglia, il server risponde subito `429 Too Many Requests` (`{"error": "too many attempts"}`), senza header `Retry-After`.
- Una chiamata con la chiave valida non azzera il contatore: i fallimenti recenti restano finché non escono dalla finestra.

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
