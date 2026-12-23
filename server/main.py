#!/usr/bin/env python3
"""Server di sincronizzazione e notifiche Web Push di Pocketly.

Conserva una sola copia dei dati, cifrata dai dispositivi (il server non conosce la password e non
può leggerla), con un numero di versione. Non unisce niente: un dispositivo può salvare solo se conosce
l'ultima versione, altrimenti riceve 409 e deve prima scaricare e unire i dati più recenti.

Per le notifiche Web Push conserva i dispositivi sottoscritti e l'elenco dei promemoria già cifrati
secondo RFC 8291 (`aes128gcm`) per le chiavi pubbliche `p256dh` dei dispositivi: anche per le notifiche
nessun testo in chiaro finisce mai sul disco del server.

Endpoint (dietro nginx, sotto /api/):
  GET    /api/health             -> {"service": "pocketly-sync", "api": 1}           (senza chiave)
  GET    /api/sync               -> {"version": n, "payload": {...} | null}         (304 se If-None-Match = versione)
  PUT    /api/sync               <- {"baseVersion": n, "payload": {...}}
                                 -> 200 {"version": n + 1} oppure 409 {"version": attuale}
  GET    /api/push/config        -> {"vapidPublicKey": "...", "devices": [...]}
  PUT    /api/push/subscription  <- {"deviceId": "...", "endpoint": "...", "p256dh": "...", "auth": "..."}
  DELETE /api/push/subscription  <- {"deviceId": "..."}
  PUT    /api/push/schedule      <- {"items": [{"id": "...", "deviceId": "...", "fireAt": n, "payload": "..."}]}
  POST   /api/push/test          <- {"deviceId": "...", "payload": "..."}

Configurazione (variabili d'ambiente):
  POCKETLY_SYNC_KEY      chiave di accesso, obbligatoria (almeno 32 caratteri)
  POCKETLY_VAPID_SUBJECT contatto VAPID (default mailto:support@pocketly.local)
  POCKETLY_DATA_DIR      cartella dei dati (default /var/lib/pocketly)
  POCKETLY_HOST          indirizzo di ascolto (default 127.0.0.1: si arriva solo tramite nginx)
  POCKETLY_PORT          porta (default 8787)

Richiede solo la libreria standard di Python (3.9 o successivo).
"""
from __future__ import annotations

import hmac
import json
import logging
import os
import re
import sys
import threading
import time
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Iterable, Optional, Tuple, Union

logger = logging.getLogger('pocketly.server')

try:
    from server.auth import (
        AccessTokenClaims,
        AuthError,
        AuthService,
        DualRateLimiter,
        extract_refresh_cookie,
        format_clear_refresh_cookie,
        format_refresh_cookie,
        valid_device_id,
        valid_vault_id,
        verify_csrf_origin_and_header,
    )
    from server.cli import has_cli_action, run_cli
    from server.db import Database, LEGACY_VAULT_ID, PushDataError, utc_now_iso
    from server.webpush import (
        PushResponse,
        endpoint_host,
        get_vapid_subject,
        send_web_push,
        valid_aes128gcm_payload,
        valid_auth_secret,
        valid_endpoint,
        valid_p256dh,
        vapid_subject_problem,
    )
except ImportError:
    from auth import (  # type: ignore[no-redef]
        AccessTokenClaims,
        AuthError,
        AuthService,
        DualRateLimiter,
        extract_refresh_cookie,
        format_clear_refresh_cookie,
        format_refresh_cookie,
        valid_device_id,
        valid_vault_id,
        verify_csrf_origin_and_header,
    )
    from cli import has_cli_action, run_cli  # type: ignore[no-redef]
    from db import Database, LEGACY_VAULT_ID, PushDataError, utc_now_iso  # type: ignore[no-redef]
    from webpush import (  # type: ignore[no-redef]
        PushResponse,
        endpoint_host,
        get_vapid_subject,
        send_web_push,
        valid_aes128gcm_payload,
        valid_auth_secret,
        valid_endpoint,
        valid_p256dh,
        vapid_subject_problem,
    )

API_VERSION = 2
MIN_KEY_LENGTH = 32
MAX_BODY_BYTES = 5 * 1024 * 1024
HISTORY_KEEP = 30
ENCRYPTED_FORMAT = 'pocketly-encrypted-backup'

MAX_PUSH_DEVICES = 16
MAX_PUSH_SCHEDULE = 5000
SENT_RETENTION_SECONDS = 30 * 24 * 3600
PUSH_RETRY_WINDOW_SECONDS = 24 * 3600
DISPATCH_INTERVAL_SECONDS = 30.0

# Dopo troppi tentativi con la chiave sbagliata da uno stesso indirizzo, si blocca per un po'.
MAX_FAILURES = 10
FAILURE_WINDOW_SECONDS = 15 * 60


class Store:
    """Dati di sincronizzazione cifrati e storico versioni su SQLite WAL, isolati per `vault_id`."""

    def __init__(self, data_dir: Path, db: Optional[Database] = None, default_vault_id: str = LEGACY_VAULT_ID):
        self.data_dir = Path(data_dir)
        self.db = db if db is not None else Database(self.data_dir)
        self._owns_db = db is None
        self.default_vault_id = default_vault_id
        self.lock = threading.Lock()
        self.db.migrate_legacy_sync()

    def read(self, vault_id: Optional[str] = None) -> dict:
        vid = vault_id or self.default_vault_id
        row = self.db.connection().execute(
            'SELECT version, updated_at, payload_json FROM sync_state WHERE vault_id = ?',
            (vid,),
        ).fetchone()
        if row is None:
            return {'version': 0, 'updatedAt': None, 'payload': None}
        return {
            'version': int(row['version']),
            'updatedAt': row['updated_at'],
            'payload': json.loads(row['payload_json']),
        }

    def save(self, base_version: int, payload: dict, vault_id: Optional[str] = None) -> tuple[bool, int]:
        """Salva se `base_version` è l'ultima per il vault. Restituisce (salvato, versione attuale)."""
        vid = vault_id or self.default_vault_id
        payload_json = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
        with self.db.transaction() as conn:
            row = conn.execute(
                'SELECT version, payload_json FROM sync_state WHERE vault_id = ?',
                (vid,),
            ).fetchone()
            current_version = int(row['version']) if row is not None else 0
            if base_version != current_version:
                return False, current_version

            self.db._ensure_vault_unlocked(conn, vid)
            if row is not None:
                # La versione precedente resta nello storico del vault: è un blob cifrato recuperabile in emergenza.
                conn.execute(
                    """
                    INSERT OR REPLACE INTO sync_history(vault_id, version, payload_json)
                    VALUES (?, ?, ?)
                    """,
                    (vid, current_version, row['payload_json']),
                )
                conn.execute(
                    """
                    DELETE FROM sync_history
                    WHERE vault_id = ?
                      AND version NOT IN (
                        SELECT version FROM sync_history
                        WHERE vault_id = ?
                        ORDER BY version DESC
                        LIMIT ?
                      )
                    """,
                    (vid, vid, HISTORY_KEEP),
                )

            new_version = current_version + 1
            conn.execute(
                """
                INSERT INTO sync_state(vault_id, version, updated_at, payload_json)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(vault_id) DO UPDATE SET
                    version = excluded.version,
                    updated_at = excluded.updated_at,
                    payload_json = excluded.payload_json
                """,
                (vid, new_version, utc_now_iso(), payload_json),
            )
            return True, new_version

    def history_versions(self, vault_id: Optional[str] = None) -> list[int]:
        vid = vault_id or self.default_vault_id
        rows = self.db.connection().execute(
            'SELECT version FROM sync_history WHERE vault_id = ? ORDER BY version ASC',
            (vid,),
        ).fetchall()
        return [int(row['version']) for row in rows]

    def read_history(self, version: int, vault_id: Optional[str] = None) -> Optional[dict]:
        vid = vault_id or self.default_vault_id
        row = self.db.connection().execute(
            'SELECT payload_json FROM sync_history WHERE vault_id = ? AND version = ?',
            (vid, version),
        ).fetchone()
        return json.loads(row['payload_json']) if row is not None else None

    def close(self) -> None:
        if self._owns_db:
            self.db.close()


class PushStore:
    """Sottoscrizioni Web Push e pianificazione cifrata (`aes128gcm`) su SQLite WAL, isolate per `vault_id`."""

    def __init__(
        self,
        data_dir: Path,
        sender=send_web_push,
        db: Optional[Database] = None,
        default_vault_id: str = LEGACY_VAULT_ID,
    ):
        self.data_dir = Path(data_dir)
        self.file = self.data_dir / 'push.json'
        self.db = db if db is not None else Database(self.data_dir)
        self._owns_db = db is None
        self.default_vault_id = default_vault_id
        self.lock = threading.Lock()
        self.sender = sender
        # Ultimo errore temporaneo per (vault_id, device_id): si scrive nel log solo quando cambia.
        self._temp_errors: dict[tuple[str, str], int] = {}
        # Un push.json rovinato ferma solo le notifiche: il server parte lo stesso, così sincronizzazione e backup
        # continuano a funzionare. Le rotte /api/push/* rispondono 503 finché il file non viene sistemato.
        try:
            self.db.migrate_legacy_push()
        except PushDataError as e:
            logger.error('Notifiche ferme, la sincronizzazione continua: %s', e)

    def _ensure_push_ready(self) -> dict[str, str]:
        if self.file.exists():
            self.db.migrate_legacy_push()
        return self.db.ensure_vapid_keys()

    def _read_unlocked(self, vault_id: Optional[str] = None) -> dict:
        vapid = self._ensure_push_ready()
        vid = vault_id or self.default_vault_id
        conn = self.db.connection()
        dev_rows = conn.execute(
            """
            SELECT device_id, user_id, endpoint, p256dh, auth, updated_at
            FROM push_devices
            WHERE vault_id = ?
            ORDER BY updated_at ASC, device_id ASC
            """,
            (vid,),
        ).fetchall()
        devices = {
            row['device_id']: {
                'deviceId': row['device_id'],
                'userId': row['user_id'],
                'endpoint': row['endpoint'],
                'p256dh': row['p256dh'],
                'auth': row['auth'],
                'updatedAt': row['updated_at'],
            }
            for row in dev_rows
        }
        sched_rows = conn.execute(
            """
            SELECT id, device_id, fire_at, payload
            FROM push_schedule
            WHERE vault_id = ?
            ORDER BY fire_at ASC, id ASC, device_id ASC
            """,
            (vid,),
        ).fetchall()
        schedule = [
            {
                'id': row['id'],
                'deviceId': row['device_id'],
                'fireAt': int(row['fire_at']),
                'payload': row['payload'],
            }
            for row in sched_rows
        ]
        sent_rows = conn.execute(
            'SELECT item_key, sent_at FROM push_sent WHERE vault_id = ?',
            (vid,),
        ).fetchall()
        sent = {row['item_key']: int(row['sent_at']) for row in sent_rows}
        return {
            'vapid': vapid,
            'devices': devices,
            'schedule': schedule,
            'sent': sent,
        }

    def _ensure_initialized(self, vault_id: Optional[str] = None) -> dict:
        return self._read_unlocked(vault_id)

    def config(self, vault_id: Optional[str] = None) -> dict:
        vapid = self._ensure_push_ready()
        vid = vault_id or self.default_vault_id
        rows = self.db.connection().execute(
            """
            SELECT device_id, p256dh, auth
            FROM push_devices
            WHERE vault_id = ?
            ORDER BY updated_at ASC, device_id ASC
            """,
            (vid,),
        ).fetchall()
        devices = [
            {
                'deviceId': row['device_id'],
                'p256dh': row['p256dh'],
                'auth': row['auth'],
            }
            for row in rows
        ]
        return {
            'vapidPublicKey': vapid['publicKey'],
            'devices': devices,
        }

    def upsert_subscription(
        self,
        device_id: str,
        endpoint: str,
        p256dh: str,
        auth: str,
        vault_id: Optional[str] = None,
        user_id: Optional[str] = None,
    ) -> None:
        self._ensure_push_ready()
        vid = vault_id or self.default_vault_id
        with self.db.transaction() as conn:
            self.db._ensure_vault_unlocked(conn, vid)
            previous = conn.execute(
                'SELECT p256dh, auth FROM push_devices WHERE vault_id = ? AND device_id = ?',
                (vid, device_id),
            ).fetchone()
            if previous is not None and (previous['p256dh'] != p256dh or previous['auth'] != auth):
                # Chiavi nuove: le voci già in calendario sono cifrate con quelle vecchie e il dispositivo non potrebbe
                # leggerle. Si tolgono; il dispositivo rimanda subito il calendario con le chiavi nuove.
                conn.execute(
                    'DELETE FROM push_schedule WHERE vault_id = ? AND device_id = ?',
                    (vid, device_id),
                )
            if previous is None:
                rows = conn.execute(
                    'SELECT device_id FROM push_devices WHERE vault_id = ? ORDER BY updated_at ASC, device_id ASC',
                    (vid,),
                ).fetchall()
                if len(rows) >= MAX_PUSH_DEVICES:
                    # Rimuove il dispositivo meno recente del vault se si supera il limite
                    oldest_id = rows[0]['device_id']
                    conn.execute(
                        'DELETE FROM push_devices WHERE vault_id = ? AND device_id = ?',
                        (vid, oldest_id),
                    )
            conn.execute(
                """
                INSERT INTO push_devices(vault_id, device_id, user_id, endpoint, p256dh, auth, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(vault_id, device_id) DO UPDATE SET
                    user_id = excluded.user_id,
                    endpoint = excluded.endpoint,
                    p256dh = excluded.p256dh,
                    auth = excluded.auth,
                    updated_at = excluded.updated_at
                """,
                (vid, device_id, user_id, endpoint, p256dh, auth, utc_now_iso()),
            )

    def remove_subscription(self, device_id: str, vault_id: Optional[str] = None) -> None:
        self._ensure_push_ready()
        vid = vault_id or self.default_vault_id
        with self.db.transaction() as conn:
            conn.execute(
                'DELETE FROM push_schedule WHERE vault_id = ? AND device_id = ?',
                (vid, device_id),
            )
            conn.execute(
                'DELETE FROM push_devices WHERE vault_id = ? AND device_id = ?',
                (vid, device_id),
            )

    def replace_schedule(self, items: list[dict], vault_id: Optional[str] = None) -> int:
        self._ensure_push_ready()
        vid = vault_id or self.default_vault_id
        now_ts = int(time.time())
        cutoff = now_ts - SENT_RETENTION_SECONDS
        with self.db.transaction() as conn:
            self.db._ensure_vault_unlocked(conn, vid)
            conn.execute(
                'DELETE FROM push_sent WHERE vault_id = ? AND sent_at < ?',
                (vid, cutoff),
            )
            devices = {
                row['device_id']
                for row in conn.execute(
                    'SELECT device_id FROM push_devices WHERE vault_id = ?',
                    (vid,),
                ).fetchall()
            }
            sent = {
                row['item_key']
                for row in conn.execute(
                    'SELECT item_key FROM push_sent WHERE vault_id = ?',
                    (vid,),
                ).fetchall()
            }

            seen: set[str] = set()
            valid_items: list[dict] = []
            for item in items[:MAX_PUSH_SCHEDULE]:
                rem_id = item['id']
                dev_id = item['deviceId']
                key = f'{rem_id}@{dev_id}'
                if dev_id not in devices or key in seen or key in sent:
                    continue
                seen.add(key)
                valid_items.append({
                    'id': rem_id,
                    'deviceId': dev_id,
                    'fireAt': item['fireAt'],
                    'payload': item['payload'],
                })

            existing_rows = conn.execute(
                'SELECT id, device_id, fire_at, payload FROM push_schedule WHERE vault_id = ?',
                (vid,),
            ).fetchall()
            existing_pending = [
                {
                    'id': row['id'],
                    'deviceId': row['device_id'],
                    'fireAt': int(row['fire_at']),
                    'payload': row['payload'],
                }
                for row in existing_rows
                if row['device_id'] in devices
                and f"{row['id']}@{row['device_id']}" not in sent
                and f"{row['id']}@{row['device_id']}" not in seen
                and int(row['fire_at']) <= now_ts
                and now_ts - int(row['fire_at']) <= PUSH_RETRY_WINDOW_SECONDS
            ]

            combined = existing_pending + valid_items
            combined.sort(key=lambda s: s.get('fireAt', 0))
            combined = combined[:MAX_PUSH_SCHEDULE]

            conn.execute('DELETE FROM push_schedule WHERE vault_id = ?', (vid,))
            conn.executemany(
                """
                INSERT INTO push_schedule(vault_id, id, device_id, fire_at, payload)
                VALUES (?, ?, ?, ?, ?)
                """,
                [(vid, s['id'], s['deviceId'], s['fireAt'], s['payload']) for s in combined],
            )
            return len(valid_items)

    def send_test(self, device_id: str, payload: str, vault_id: Optional[str] = None) -> Optional[int]:
        vapid = self._ensure_push_ready()
        vid = vault_id or self.default_vault_id
        row = self.db.connection().execute(
            'SELECT endpoint FROM push_devices WHERE vault_id = ? AND device_id = ?',
            (vid, device_id),
        ).fetchone()
        if row is None:
            return None
        endpoint = row['endpoint']
        try:
            status = self.sender(endpoint, payload, vapid, ttl=300)
        except Exception as e:
            logger.warning(
                'Invio notifica di prova fallito con eccezione per device %s (%s): %s',
                device_id,
                endpoint_host(endpoint),
                e,
            )
            return PushResponse(0, str(e))
        status_code = int(status)
        if status_code < 200 or status_code >= 300:
            resp_body = getattr(status, 'body', '')
            logger.warning(
                'Invio notifica di prova fallito per device %s (%s): HTTP %d %s',
                device_id,
                endpoint_host(endpoint),
                status_code,
                resp_body,
            )
        if status_code in (404, 410):
            self.remove_subscription(device_id, vault_id=vid)
        return status

    def describe_test_result(self, device_id: str, status: int, vault_id: Optional[str] = None) -> dict:
        """
        La risposta di /api/push/test: il codice del servizio push e, se l'invio non è riuscito, il motivo che il servizio
        ha dato (il campo `reason` del suo JSON, per esempio "BadJwtToken" di Apple, o il testo accorciato) e quale
        servizio era. Così l'app può dire perché la notifica non è arrivata invece di un generico "non riuscito".
        """
        code = int(status)
        result: dict = {'status': code}
        if 200 <= code < 300:
            return result
        body = str(getattr(status, 'body', '') or '').strip()
        reason = ''
        if body:
            try:
                parsed = json.loads(body)
                if isinstance(parsed, dict) and isinstance(parsed.get('reason'), str):
                    reason = parsed['reason']
            except ValueError:
                pass
            if not reason:
                reason = body
        if reason:
            result['reason'] = reason[:200]
        vid = vault_id or self.default_vault_id
        row = self.db.connection().execute(
            'SELECT endpoint FROM push_devices WHERE vault_id = ? AND device_id = ?',
            (vid, device_id),
        ).fetchone()
        if row is not None:
            result['service'] = endpoint_host(row['endpoint'])
        return result

    def dispatch_due(self, now_ts: Optional[int] = None, vault_id: Optional[str] = None) -> int:
        """Invia i promemoria scaduti (`fireAt <= now_ts`). Restituisce il numero di invii riusciti."""
        vapid = self._ensure_push_ready()
        now = int(time.time()) if now_ts is None else now_ts
        conn = self.db.connection()

        if vault_id is not None:
            due_rows = conn.execute(
                """
                SELECT vault_id, id, device_id, fire_at, payload
                FROM push_schedule
                WHERE fire_at <= ? AND vault_id = ?
                ORDER BY fire_at ASC
                """,
                (now, vault_id),
            ).fetchall()
        else:
            due_rows = conn.execute(
                """
                SELECT vault_id, id, device_id, fire_at, payload
                FROM push_schedule
                WHERE fire_at <= ?
                ORDER BY fire_at ASC
                """,
                (now,),
            ).fetchall()

        if not due_rows:
            return 0

        dev_rows = conn.execute('SELECT vault_id, device_id, endpoint FROM push_devices').fetchall()
        devices = {(row['vault_id'], row['device_id']): row['endpoint'] for row in dev_rows}
        sent_rows = conn.execute('SELECT vault_id, item_key FROM push_sent').fetchall()
        sent = {(row['vault_id'], row['item_key']) for row in sent_rows}

        expired_devices: set[tuple[str, str]] = set()
        delivered_keys: set[tuple[str, str]] = set()
        drop_rows: set[tuple[str, str, str]] = set()
        delivered_count = 0

        for item in due_rows:
            v_id = item['vault_id']
            rem_id = item['id']
            dev_id = item['device_id']
            item_key = f'{rem_id}@{dev_id}'
            endpoint = devices.get((v_id, dev_id))
            if not endpoint or (v_id, dev_id) in expired_devices or (v_id, item_key) in sent:
                drop_rows.add((v_id, rem_id, dev_id))
                continue
            if now - int(item['fire_at']) > PUSH_RETRY_WINDOW_SECONDS:
                drop_rows.add((v_id, rem_id, dev_id))
                continue

            try:
                status = self.sender(endpoint, item['payload'], vapid)
            except Exception as e:
                logger.warning('Eccezione durante invio push per %s (%s): %s', item_key, endpoint_host(endpoint), e)
                status = PushResponse(0, str(e))
            status_code = int(status)
            err_key = (v_id, dev_id)
            if 200 <= status_code < 300:
                delivered_keys.add((v_id, item_key))
                drop_rows.add((v_id, rem_id, dev_id))
                delivered_count += 1
                self._temp_errors.pop(err_key, None)
            elif status_code in (404, 410):
                resp_body = getattr(status, 'body', '')
                logger.warning(
                    'Push gateway (%s) ha risposto %d per %s: rimuovo sottoscrizione. Risposta: %s',
                    endpoint_host(endpoint),
                    status_code,
                    dev_id,
                    resp_body,
                )
                expired_devices.add(err_key)
                drop_rows.add((v_id, rem_id, dev_id))
            elif 400 <= status_code < 500 and status_code != 429:
                resp_body = getattr(status, 'body', '')
                logger.warning(
                    'Push gateway ha rifiutato definitivamente il promemoria %s per %s: HTTP %d. Risposta: %s',
                    item_key,
                    dev_id,
                    status_code,
                    resp_body,
                )
                drop_rows.add((v_id, rem_id, dev_id))
            else:
                # Si riprova per 24 ore: nel log basta una riga quando l'errore compare o cambia, non una ogni 30 secondi.
                if self._temp_errors.get(err_key) != status_code:
                    self._temp_errors[err_key] = status_code
                    logger.warning(
                        'Errore temporaneo push gateway (%s) per %s: HTTP %d, si riprova. Risposta: %s',
                        endpoint_host(endpoint),
                        dev_id,
                        status_code,
                        getattr(status, 'body', ''),
                    )

        if expired_devices or delivered_keys or drop_rows:
            with self.db.transaction() as conn:
                for v_id, dev_id in expired_devices:
                    conn.execute(
                        'DELETE FROM push_devices WHERE vault_id = ? AND device_id = ?',
                        (v_id, dev_id),
                    )
                for v_id, item_key in delivered_keys:
                    conn.execute(
                        'INSERT OR IGNORE INTO push_sent(vault_id, item_key, sent_at) VALUES (?, ?, ?)',
                        (v_id, item_key, now),
                    )
                for v_id, rem_id, dev_id in drop_rows:
                    conn.execute(
                        'DELETE FROM push_schedule WHERE vault_id = ? AND id = ? AND device_id = ?',
                        (v_id, rem_id, dev_id),
                    )

        return delivered_count

    def close(self) -> None:
        if self._owns_db:
            self.db.close()


class Failures:
    def __init__(self, prune_threshold: int = 256):
        self.lock = threading.Lock()
        self.by_ip: dict[str, list[float]] = {}
        self.prune_threshold = prune_threshold

    def _prune_unlocked(self, now: float) -> None:
        if len(self.by_ip) <= self.prune_threshold:
            return
        stale = [
            k for k, ts_list in self.by_ip.items()
            if not any(now - t < FAILURE_WINDOW_SECONDS for t in ts_list)
        ]
        for k in stale:
            self.by_ip.pop(k, None)

    def blocked(self, ip: str) -> bool:
        now = time.monotonic()
        with self.lock:
            self._prune_unlocked(now)
            recent = [t for t in self.by_ip.get(ip, []) if now - t < FAILURE_WINDOW_SECONDS]
            if recent:
                self.by_ip[ip] = recent
            else:
                self.by_ip.pop(ip, None)
            return len(recent) >= MAX_FAILURES

    def add(self, ip: str) -> None:
        now = time.monotonic()
        with self.lock:
            self.by_ip.setdefault(ip, []).append(now)
            self._prune_unlocked(now)


def valid_payload(payload: object) -> bool:
    """Il server accetta solo dati cifrati v1/v2: i dati in chiaro non devono mai finire sul disco del server."""
    if not isinstance(payload, dict) or payload.get('format') != ENCRYPTED_FORMAT:
        return False
    version = payload.get('version')
    if version == 2:
        if not all(isinstance(payload.get(k), str) and len(payload[k]) > 0 for k in ('iv', 'data')):
            return False
        compression = payload.get('compression')
        if compression is not None and compression != 'gzip':
            return False
        key_version = payload.get('keyVersion')
        if key_version is not None and (
            not isinstance(key_version, int) or isinstance(key_version, bool) or key_version < 1
        ):
            return False
        return True
    if version is not None and version != 1:
        return False
    iterations = payload.get('iterations')
    return (
        all(isinstance(payload.get(k), str) for k in ('salt', 'iv', 'data'))
        and isinstance(iterations, int)
        and not isinstance(iterations, bool)
    )


def valid_schedule_item(item: object) -> bool:
    return (
        isinstance(item, dict)
        and isinstance(item.get('id'), str)
        and 1 <= len(item['id']) <= 200
        and valid_device_id(item.get('deviceId'))
        and isinstance(item.get('fireAt'), int)
        and not isinstance(item.get('fireAt'), bool)
        and item['fireAt'] > 0
        and valid_aes128gcm_payload(item.get('payload'))
    )


def push_safe(method):
    """Se push.json è rovinato, le sole rotte delle notifiche rispondono 503 invece di far cadere la connessione."""

    def wrapper(self):
        try:
            method(self)
        except PushDataError as e:
            logger.error('Richiesta notifiche non servita: %s', e)
            self.send_json(HTTPStatus.SERVICE_UNAVAILABLE, {'error': 'push unavailable'})
        except AuthError as e:
            self.send_json(e.status, {'error': e.code, 'message': e.message})

    return wrapper


_VAULT_ROUTE_RE = re.compile(
    r'^/api/vaults/([A-Za-z0-9_-]{3,64})/(sync|push/config|push/subscription|push/schedule|push/test)$'
)
_USER_PUBKEY_RE = re.compile(r'^/api/users/([^/]+)/public-key$')
_VAULT_MEMBERS_RE = re.compile(r'^/api/vaults/([A-Za-z0-9_-]{3,64})/members$')
_VAULT_MEMBER_ITEM_RE = re.compile(r'^/api/vaults/([A-Za-z0-9_-]{3,64})/members/([A-Za-z0-9_-]{1,128})$')
_VAULT_INVITES_RE = re.compile(r'^/api/vaults/([A-Za-z0-9_-]{3,64})/invites$')
_VAULT_INVITE_ACTION_RE = re.compile(
    r'^/api/vaults/([A-Za-z0-9_-]{3,64})/invites/([A-Za-z0-9_-]{1,128})/(accept|decline|revoke)$'
)
_VAULT_INVITE_ITEM_RE = re.compile(r'^/api/vaults/([A-Za-z0-9_-]{3,64})/invites/([A-Za-z0-9_-]{1,128})$')
_SESSION_ITEM_RE = re.compile(r'^/api/sessions/([A-Za-z0-9_-]{1,128})$')
_INVITE_ITEM_RE = re.compile(r'^/api/admin/invites/([A-Za-z0-9_-]{1,128})$')
_LOG_QUERY_RE = re.compile(r'\?[^ \t\r\n]*')
_LOG_USERS_RE = re.compile(r'/api/users/[^ /\t\r\n]+')


def _sanitize_log_text(text: str) -> str:
    text = _LOG_QUERY_RE.sub('', text)
    text = _LOG_USERS_RE.sub('/api/users/<redacted>', text)
    return text


def make_handler(
    store: Store,
    push_store: PushStore,
    key: str,
    failures: Failures,
    auth_service: Optional[AuthService] = None,
    auth_failures: Optional[DualRateLimiter] = None,
    secure_cookies: bool = True,
):
    resolved_auth = auth_service if auth_service is not None else AuthService(store.db)
    resolved_auth_failures = auth_failures if auth_failures is not None else DualRateLimiter(
        max_failures=MAX_FAILURES,
        window_seconds=FAILURE_WINDOW_SECONDS,
    )

    class Handler(BaseHTTPRequestHandler):
        server_version = 'pocketly-sync'
        sys_version = ''

        def log_message(self, fmt, *args):  # niente dati sensibili nei log: solo IP, metodo/percorso sanitizzato ed esito
            rendered = _sanitize_log_text(fmt % args)
            sys.stderr.write('%s %s\n' % (self.client_ip(), rendered))

        def client_ip(self) -> str:
            # Fida X-Real-IP solo quando la connessione proviene dal reverse proxy su loopback.
            peer_ip = self.client_address[0]
            if peer_ip in ('127.0.0.1', '::1'):
                forwarded = self.headers.get('X-Real-IP', '').strip()
                if forwarded:
                    return forwarded
            return peer_ip

        def send_json(
            self,
            status: int,
            body: Optional[dict] = None,
            extra: Optional[Union[dict[str, str], Iterable[Tuple[str, str]]]] = None,
        ) -> None:
            raw = b'' if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Cache-Control', 'no-store')
            if extra is not None:
                items = extra.items() if isinstance(extra, dict) else extra
                for k, v in items:
                    self.send_header(k, v)
            if body is not None:
                self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(raw)))
            self.end_headers()
            if raw:
                self.wfile.write(raw)

        def authorized(self) -> bool:
            if resolved_auth.is_accounts_mode(key):
                self.send_json(HTTPStatus.GONE, {'error': 'legacy sync retired', 'authMode': 'accounts'})
                return False
            ip = self.client_ip()
            if failures.blocked(ip):
                self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {'error': 'too many attempts'})
                return False
            auth = self.headers.get('Authorization', '')
            given = auth[7:].strip() if auth.startswith('Bearer ') else ''
            if given and hmac.compare_digest(given.encode('utf-8'), key.encode('utf-8')):
                return True
            failures.add(ip)
            self.send_json(HTTPStatus.UNAUTHORIZED, {'error': 'invalid key'})
            return False

        def require_bearer(self) -> Optional[AccessTokenClaims]:
            auth = self.headers.get('Authorization', '')
            token = auth[7:].strip() if auth.startswith('Bearer ') else ''
            claims = resolved_auth.verify_access_token(token) if token else None
            if claims is None:
                self.send_json(HTTPStatus.UNAUTHORIZED, {'error': 'unauthorized'})
                return None
            return claims

        def require_admin(self) -> Optional[AccessTokenClaims]:
            claims = self.require_bearer()
            if claims is None:
                return None
            if claims.role != 'admin':
                self.send_json(HTTPStatus.FORBIDDEN, {'error': 'forbidden'})
                return None
            return claims

        def require_vault_member(self, vault_id: str) -> Optional[tuple[AccessTokenClaims, dict]]:
            claims = self.require_bearer()
            if claims is None:
                return None
            if not valid_vault_id(vault_id):
                self.send_json(HTTPStatus.FORBIDDEN, {'error': 'forbidden'})
                return None
            membership = resolved_auth.get_vault_membership(claims.user_id, vault_id)
            if membership is None:
                self.send_json(HTTPStatus.FORBIDDEN, {'error': 'forbidden'})
                return None
            return claims, membership

        def require_csrf(self) -> bool:
            if not verify_csrf_origin_and_header(self.headers):
                self.send_json(HTTPStatus.FORBIDDEN, {'error': 'csrf check failed'})
                return False
            return True

        def read_json_body(self) -> Optional[dict]:
            try:
                length = int(self.headers.get('Content-Length', ''))
            except ValueError:
                self.send_json(HTTPStatus.LENGTH_REQUIRED, {'error': 'length required'})
                return None
            if length <= 0 or length > MAX_BODY_BYTES:
                self.send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {'error': 'body too large'})
                return None
            try:
                body = json.loads(self.rfile.read(length).decode('utf-8'))
            except (ValueError, UnicodeDecodeError):
                self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid json'})
                return None
            if not isinstance(body, dict):
                self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid body'})
                return None
            return body

        def path_only(self) -> str:
            return self.path.split('?', 1)[0].rstrip('/')

        def _handle_sync_get(self, vault_id: Optional[str] = None) -> None:
            current = store.read(vault_id=vault_id)
            etag = f'"{current["version"]}"'
            if self.headers.get('If-None-Match') == etag:
                self.send_json(HTTPStatus.NOT_MODIFIED, None, {'ETag': etag})
                return
            self.send_json(
                HTTPStatus.OK,
                {'version': current['version'], 'updatedAt': current['updatedAt'], 'payload': current['payload']},
                {'ETag': etag},
            )

        def _handle_sync_put(self, vault_id: Optional[str] = None, expected_key_version: Optional[int] = None) -> None:
            body = self.read_json_body()
            if body is None:
                return
            base = body.get('baseVersion')
            payload = body.get('payload')
            if not isinstance(base, int) or isinstance(base, bool) or not valid_payload(payload):
                self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid body'})
                return
            if vault_id is not None and expected_key_version is not None:
                payload_kv = payload.get('keyVersion')
                if payload.get('version') == 2 and (
                    (payload_kv is not None and payload_kv != expected_key_version)
                    or (expected_key_version > 1 and payload_kv is None)
                ):
                    self.send_json(
                        HTTPStatus.CONFLICT,
                        {'error': 'key_version_mismatch', 'keyVersion': expected_key_version},
                    )
                    return
            saved, version = store.save(base, payload, vault_id=vault_id)
            self.send_json(HTTPStatus.OK if saved else HTTPStatus.CONFLICT, {'version': version})

        def _handle_push_subscription_put(
            self,
            vault_id: Optional[str] = None,
            user_id: Optional[str] = None,
        ) -> None:
            body = self.read_json_body()
            if body is None:
                return
            dev_id = body.get('deviceId')
            endpoint = body.get('endpoint')
            p256dh = body.get('p256dh')
            auth = body.get('auth')
            if (
                not valid_device_id(dev_id)
                or not valid_endpoint(endpoint)
                or not valid_p256dh(p256dh)
                or not valid_auth_secret(auth)
            ):
                self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid subscription'})
                return
            push_store.upsert_subscription(
                dev_id,
                endpoint,
                p256dh,
                auth,
                vault_id=vault_id,
                user_id=user_id,
            )
            self.send_json(HTTPStatus.OK, {'ok': True})

        def _handle_push_schedule_put(self, vault_id: Optional[str] = None) -> None:
            body = self.read_json_body()
            if body is None:
                return
            items = body.get('items')
            if not isinstance(items, list) or len(items) > MAX_PUSH_SCHEDULE or not all(valid_schedule_item(x) for x in items):
                self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid schedule'})
                return
            scheduled = push_store.replace_schedule(items, vault_id=vault_id)
            self.send_json(HTTPStatus.OK, {'scheduled': scheduled})

        def _handle_push_test_post(self, vault_id: Optional[str] = None) -> None:
            body = self.read_json_body()
            if body is None:
                return
            dev_id = body.get('deviceId')
            payload = body.get('payload')
            if not valid_device_id(dev_id) or not valid_aes128gcm_payload(payload):
                self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid test payload'})
                return
            status = push_store.send_test(dev_id, payload, vault_id=vault_id)
            if status is None:
                self.send_json(HTTPStatus.NOT_FOUND, {'error': 'device not registered'})
                return
            self.send_json(HTTPStatus.OK, push_store.describe_test_result(dev_id, status, vault_id=vault_id))

        @push_safe
        def do_GET(self):
            path = self.path_only()
            if path == '/api/health':
                auth_mode = 'accounts' if resolved_auth.is_accounts_mode(key) else 'legacy'
                self.send_json(HTTPStatus.OK, {'service': 'pocketly-sync', 'api': API_VERSION, 'authMode': auth_mode})
                return
            if path == '/api/sync':
                if not self.authorized():
                    return
                self._handle_sync_get()
                return
            if path == '/api/push/config':
                if not self.authorized():
                    return
                self.send_json(HTTPStatus.OK, push_store.config())
                return
            if path == '/api/sessions':
                claims = self.require_bearer()
                if claims is None:
                    return
                self.send_json(HTTPStatus.OK, {'sessions': resolved_auth.list_sessions(claims.user_id, claims.session_id)})
                return
            if path == '/api/admin/invites':
                claims = self.require_admin()
                if claims is None:
                    return
                self.send_json(HTTPStatus.OK, {'invites': resolved_auth.list_invites()})
                return
            if path == '/api/vaults':
                claims = self.require_bearer()
                if claims is None:
                    return
                self.send_json(HTTPStatus.OK, {'vaults': resolved_auth.list_user_vaults(claims.user_id)})
                return
            if path == '/api/vault-invites':
                claims = self.require_bearer()
                if claims is None:
                    return
                self.send_json(HTTPStatus.OK, {'invites': resolved_auth.list_received_vault_invites(claims.user_id)})
                return

            user_pubkey_match = _USER_PUBKEY_RE.match(path)
            if user_pubkey_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                raw_username = urllib.parse.unquote(user_pubkey_match.group(1))
                self.send_json(HTTPStatus.OK, resolved_auth.get_user_public_key(raw_username))
                return

            vault_members_match = _VAULT_MEMBERS_RE.match(path)
            if vault_members_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                self.send_json(
                    HTTPStatus.OK,
                    resolved_auth.list_vault_members(claims.user_id, vault_members_match.group(1)),
                )
                return

            vault_member_match = _VAULT_MEMBER_ITEM_RE.match(path)
            if vault_member_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                result = resolved_auth.remove_vault_member(
                    owner_id=claims.user_id,
                    vault_id=vault_member_match.group(1),
                    target_user_id=vault_member_match.group(2),
                    expected_key_version=body.get('expectedKeyVersion'),
                    member_deks=body.get('memberDeks'),
                )
                self.send_json(HTTPStatus.OK, result)
                return

            vault_invite_item_match = _VAULT_INVITE_ITEM_RE.match(path)
            if vault_invite_item_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                resolved_auth.dismiss_vault_invite(
                    claims.user_id,
                    vault_invite_item_match.group(1),
                    vault_invite_item_match.group(2),
                    action='revoke',
                )
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            vault_match = _VAULT_ROUTE_RE.match(path)
            if vault_match:
                vault_id, sub_route = vault_match.group(1), vault_match.group(2)
                if sub_route == 'sync':
                    if self.require_vault_member(vault_id) is None:
                        return
                    self._handle_sync_get(vault_id=vault_id)
                    return
                if sub_route == 'push/config':
                    if self.require_vault_member(vault_id) is None:
                        return
                    self.send_json(HTTPStatus.OK, push_store.config(vault_id=vault_id))
                    return

            self.send_json(HTTPStatus.NOT_FOUND, {'error': 'not found'})

        @push_safe
        def do_PUT(self):
            path = self.path_only()
            if path == '/api/sync':
                if not self.authorized():
                    return
                self._handle_sync_put()
                return
            if path == '/api/push/subscription':
                if not self.authorized():
                    return
                self._handle_push_subscription_put()
                return
            if path == '/api/push/schedule':
                if not self.authorized():
                    return
                self._handle_push_schedule_put()
                return

            vault_member_match = _VAULT_MEMBER_ITEM_RE.match(path)
            if vault_member_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                result = resolved_auth.remove_vault_member(
                    owner_id=claims.user_id,
                    vault_id=vault_member_match.group(1),
                    target_user_id=vault_member_match.group(2),
                    expected_key_version=body.get('expectedKeyVersion'),
                    member_deks=body.get('memberDeks'),
                )
                self.send_json(HTTPStatus.OK, result)
                return

            vault_invite_item_match = _VAULT_INVITE_ITEM_RE.match(path)
            if vault_invite_item_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                resolved_auth.dismiss_vault_invite(
                    claims.user_id,
                    vault_invite_item_match.group(1),
                    vault_invite_item_match.group(2),
                    action='revoke',
                )
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            vault_match = _VAULT_ROUTE_RE.match(path)
            if vault_match:
                vault_id, sub_route = vault_match.group(1), vault_match.group(2)
                ctx = self.require_vault_member(vault_id)
                if ctx is None:
                    return
                claims, membership = ctx
                if sub_route == 'sync':
                    self._handle_sync_put(vault_id=vault_id, expected_key_version=int(membership['keyVersion']))
                    return
                if sub_route == 'push/subscription':
                    self._handle_push_subscription_put(vault_id=vault_id, user_id=claims.user_id)
                    return
                if sub_route == 'push/schedule':
                    self._handle_push_schedule_put(vault_id=vault_id)
                    return

            self.send_json(HTTPStatus.NOT_FOUND, {'error': 'not found'})

        @push_safe
        def do_POST(self):
            path = self.path_only()
            if path == '/api/push/test':
                if not self.authorized():
                    return
                self._handle_push_test_post()
                return
            if path == '/api/sync':
                self.send_json(HTTPStatus.METHOD_NOT_ALLOWED, {'error': 'method not allowed'})
                return

            if path == '/api/auth/params':
                body = self.read_json_body()
                if body is None:
                    return
                params = resolved_auth.get_kdf_params(body.get('username'))
                self.send_json(HTTPStatus.OK, params)
                return

            if path == '/api/auth/register':
                body = self.read_json_body()
                if body is None:
                    return
                ip = self.client_ip()
                uname = body.get('username') if isinstance(body.get('username'), str) else None
                if resolved_auth_failures.blocked(ip, uname):
                    self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {'error': 'too many attempts'})
                    return
                try:
                    resp, refresh_tok = resolved_auth.register(
                        invite_code=body.get('inviteCode'),
                        username=body.get('username'),
                        kdf_salt=body.get('kdfSalt'),
                        kdf_iterations=body.get('kdfIterations'),
                        auth_key=body.get('authKey'),
                        public_key=body.get('publicKey'),
                        encrypted_private_key=body.get('encryptedPrivateKey'),
                        encrypted_recovery_blob=body.get('encryptedRecoveryBlob'),
                        wrapped_dek=body.get('wrappedDek'),
                        vault_name=body.get('vaultName'),
                        device_id=body.get('deviceId'),
                        device_name=body.get('deviceName'),
                    )
                except AuthError as exc:
                    resolved_auth_failures.add(ip, uname)
                    self.send_json(exc.status, {'error': exc.code, 'message': exc.message})
                    return
                self.send_json(
                    HTTPStatus.CREATED,
                    resp,
                    [('Set-Cookie', format_refresh_cookie(refresh_tok, secure=secure_cookies))],
                )
                return

            if path == '/api/auth/login':
                body = self.read_json_body()
                if body is None:
                    return
                ip = self.client_ip()
                uname = body.get('username') if isinstance(body.get('username'), str) else None
                if resolved_auth_failures.blocked(ip, uname):
                    self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {'error': 'too many attempts'})
                    return
                try:
                    resp, refresh_tok = resolved_auth.login(
                        username=body.get('username'),
                        auth_key=body.get('authKey'),
                        device_id=body.get('deviceId'),
                        device_name=body.get('deviceName'),
                    )
                except AuthError as exc:
                    resolved_auth_failures.add(ip, uname)
                    self.send_json(exc.status, {'error': exc.code, 'message': exc.message})
                    return
                self.send_json(
                    HTTPStatus.OK,
                    resp,
                    [('Set-Cookie', format_refresh_cookie(refresh_tok, secure=secure_cookies))],
                )
                return

            if path == '/api/auth/refresh':
                if not self.require_csrf():
                    return
                raw_refresh = extract_refresh_cookie(self.headers.get('Cookie'))
                try:
                    resp, new_refresh = resolved_auth.refresh_session(raw_refresh)
                except AuthError as exc:
                    self.send_json(
                        exc.status,
                        {'error': exc.code, 'message': exc.message},
                        [('Set-Cookie', format_clear_refresh_cookie(secure=secure_cookies))],
                    )
                    return
                self.send_json(
                    HTTPStatus.OK,
                    resp,
                    [('Set-Cookie', format_refresh_cookie(new_refresh, secure=secure_cookies))],
                )
                return

            if path == '/api/auth/logout':
                raw_refresh = extract_refresh_cookie(self.headers.get('Cookie'))
                auth_header = self.headers.get('Authorization', '')
                if raw_refresh is not None or not auth_header:
                    if not self.require_csrf():
                        return
                token = auth_header[7:].strip() if auth_header.startswith('Bearer ') else ''
                claims = resolved_auth.verify_access_token(token) if token else None
                if claims is not None:
                    resolved_auth.logout_by_session(claims.session_id, claims.user_id)
                if raw_refresh:
                    resolved_auth.logout_by_refresh_token(raw_refresh)
                self.send_json(
                    HTTPStatus.OK,
                    {'ok': True},
                    [('Set-Cookie', format_clear_refresh_cookie(secure=secure_cookies))],
                )
                return

            if path == '/api/auth/change-password':
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                resolved_auth.change_password(
                    user_id=claims.user_id,
                    current_session_id=claims.session_id,
                    current_device_id=claims.device_id,
                    current_auth_key=body.get('currentAuthKey'),
                    new_auth_key=body.get('newAuthKey'),
                    new_kdf_salt=body.get('newKdfSalt'),
                    new_kdf_iterations=body.get('newKdfIterations'),
                    encrypted_private_key=body.get('encryptedPrivateKey'),
                    vault_deks=body.get('vaultDeks'),
                    encrypted_recovery_blob=body.get('encryptedRecoveryBlob'),
                    revoke_other_sessions=bool(body.get('revokeOtherSessions', False)),
                )
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            if path == '/api/auth/recover/blob':
                body = self.read_json_body()
                if body is None:
                    return
                ip = self.client_ip()
                uname = body.get('username') if isinstance(body.get('username'), str) else None
                if resolved_auth_failures.blocked(ip, uname):
                    self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {'error': 'too many attempts'})
                    return
                try:
                    data = resolved_auth.get_recovery_blob(body.get('username'), body.get('resetToken'))
                except AuthError as exc:
                    resolved_auth_failures.add(ip, uname)
                    self.send_json(exc.status, {'error': exc.code, 'message': exc.message})
                    return
                self.send_json(HTTPStatus.OK, data)
                return

            if path == '/api/auth/recover':
                body = self.read_json_body()
                if body is None:
                    return
                ip = self.client_ip()
                uname = body.get('username') if isinstance(body.get('username'), str) else None
                if resolved_auth_failures.blocked(ip, uname):
                    self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {'error': 'too many attempts'})
                    return
                try:
                    resp, refresh_tok = resolved_auth.recover_account(
                        username=body.get('username'),
                        reset_token=body.get('resetToken'),
                        new_auth_key=body.get('newAuthKey'),
                        new_kdf_salt=body.get('newKdfSalt'),
                        new_kdf_iterations=body.get('newKdfIterations'),
                        encrypted_private_key=body.get('encryptedPrivateKey'),
                        vault_deks=body.get('vaultDeks'),
                        encrypted_recovery_blob=body.get('encryptedRecoveryBlob'),
                        device_id=body.get('deviceId'),
                        device_name=body.get('deviceName'),
                    )
                except AuthError as exc:
                    resolved_auth_failures.add(ip, uname)
                    self.send_json(exc.status, {'error': exc.code, 'message': exc.message})
                    return
                self.send_json(
                    HTTPStatus.OK,
                    resp,
                    [('Set-Cookie', format_refresh_cookie(refresh_tok, secure=secure_cookies))],
                )
                return

            if path == '/api/admin/invites':
                claims = self.require_admin()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                role = body.get('role', 'member')
                ttl_hours = body.get('ttlHours', 24)
                invite = resolved_auth.create_invite(role=role, ttl_hours=ttl_hours, created_by=claims.user_id)
                self.send_json(HTTPStatus.CREATED, invite)
                return

            if path == '/api/admin/password-resets':
                claims = self.require_admin()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                ttl_hours = body.get('ttlHours', 1)
                reset = resolved_auth.create_password_reset(
                    body.get('username'),
                    ttl_hours=ttl_hours,
                    created_by=claims.user_id,
                )
                self.send_json(HTTPStatus.CREATED, reset)
                return

            if path == '/api/vaults':
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                created = resolved_auth.create_vault(
                    user_id=claims.user_id,
                    name=body.get('name'),
                    wrapped_dek=body.get('wrappedDek'),
                    kind=body.get('kind', 'shared'),
                    vault_id=body.get('id'),
                )
                self.send_json(HTTPStatus.CREATED, {'vault': created})
                return

            vault_invites_match = _VAULT_INVITES_RE.match(path)
            if vault_invites_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                invite = resolved_auth.create_vault_invite(
                    owner_id=claims.user_id,
                    vault_id=vault_invites_match.group(1),
                    username=body.get('username'),
                    ephemeral_pub=body.get('ephemeralPub'),
                    wrapped_dek=body.get('wrappedDek'),
                    key_version=body.get('keyVersion'),
                )
                self.send_json(HTTPStatus.CREATED, {'invite': invite})
                return

            vault_invite_action_match = _VAULT_INVITE_ACTION_RE.match(path)
            if vault_invite_action_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                vault_id, invite_id, action = (
                    vault_invite_action_match.group(1),
                    vault_invite_action_match.group(2),
                    vault_invite_action_match.group(3),
                )
                if action == 'accept':
                    body = self.read_json_body()
                    if body is None:
                        return
                    vault = resolved_auth.accept_vault_invite(
                        user_id=claims.user_id,
                        vault_id=vault_id,
                        invite_id=invite_id,
                        wrapped_dek=body.get('wrappedDek'),
                    )
                    self.send_json(HTTPStatus.OK, {'vault': vault})
                    return
                resolved_auth.dismiss_vault_invite(claims.user_id, vault_id, invite_id, action=action)
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            vault_member_match = _VAULT_MEMBER_ITEM_RE.match(path)
            if vault_member_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                result = resolved_auth.remove_vault_member(
                    owner_id=claims.user_id,
                    vault_id=vault_member_match.group(1),
                    target_user_id=vault_member_match.group(2),
                    expected_key_version=body.get('expectedKeyVersion'),
                    member_deks=body.get('memberDeks'),
                )
                self.send_json(HTTPStatus.OK, result)
                return

            vault_invite_item_match = _VAULT_INVITE_ITEM_RE.match(path)
            if vault_invite_item_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                resolved_auth.dismiss_vault_invite(
                    claims.user_id,
                    vault_invite_item_match.group(1),
                    vault_invite_item_match.group(2),
                    action='revoke',
                )
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            vault_match = _VAULT_ROUTE_RE.match(path)
            if vault_match:
                vault_id, sub_route = vault_match.group(1), vault_match.group(2)
                if sub_route == 'push/test':
                    if self.require_vault_member(vault_id) is None:
                        return
                    self._handle_push_test_post(vault_id=vault_id)
                    return
                if sub_route == 'sync':
                    self.send_json(HTTPStatus.METHOD_NOT_ALLOWED, {'error': 'method not allowed'})
                    return

            self.send_json(HTTPStatus.NOT_FOUND, {'error': 'not found'})

        @push_safe
        def do_DELETE(self):
            path = self.path_only()
            if path == '/api/push/subscription':
                if not self.authorized():
                    return
                body = self.read_json_body()
                if body is None:
                    return
                dev_id = body.get('deviceId')
                if not valid_device_id(dev_id):
                    self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid deviceId'})
                    return
                push_store.remove_subscription(dev_id)
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            session_match = _SESSION_ITEM_RE.match(path)
            if session_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                resolved_auth.revoke_session(claims.user_id, session_match.group(1))
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            invite_match = _INVITE_ITEM_RE.match(path)
            if invite_match:
                claims = self.require_admin()
                if claims is None:
                    return
                ok = resolved_auth.revoke_invite(invite_match.group(1))
                if not ok:
                    self.send_json(HTTPStatus.NOT_FOUND, {'error': 'invite not found'})
                    return
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            vault_member_match = _VAULT_MEMBER_ITEM_RE.match(path)
            if vault_member_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                body = self.read_json_body()
                if body is None:
                    return
                result = resolved_auth.remove_vault_member(
                    owner_id=claims.user_id,
                    vault_id=vault_member_match.group(1),
                    target_user_id=vault_member_match.group(2),
                    expected_key_version=body.get('expectedKeyVersion'),
                    member_deks=body.get('memberDeks'),
                )
                self.send_json(HTTPStatus.OK, result)
                return

            vault_invite_item_match = _VAULT_INVITE_ITEM_RE.match(path)
            if vault_invite_item_match:
                claims = self.require_bearer()
                if claims is None:
                    return
                resolved_auth.dismiss_vault_invite(
                    claims.user_id,
                    vault_invite_item_match.group(1),
                    vault_invite_item_match.group(2),
                    action='revoke',
                )
                self.send_json(HTTPStatus.OK, {'ok': True})
                return

            vault_match = _VAULT_ROUTE_RE.match(path)
            if vault_match:
                vault_id, sub_route = vault_match.group(1), vault_match.group(2)
                if sub_route == 'push/subscription':
                    ctx = self.require_vault_member(vault_id)
                    if ctx is None:
                        return
                    claims, membership = ctx
                    body = self.read_json_body()
                    if body is None:
                        return
                    dev_id = body.get('deviceId')
                    if not valid_device_id(dev_id):
                        self.send_json(HTTPStatus.BAD_REQUEST, {'error': 'invalid deviceId'})
                        return
                    if membership['role'] != 'owner' and dev_id != claims.device_id:
                        row = store.db.connection().execute(
                            'SELECT user_id FROM push_devices WHERE vault_id = ? AND device_id = ?',
                            (vault_id, dev_id),
                        ).fetchone()
                        if row is not None and row['user_id'] != claims.user_id:
                            self.send_json(HTTPStatus.FORBIDDEN, {'error': 'forbidden'})
                            return
                    push_store.remove_subscription(dev_id, vault_id=vault_id)
                    self.send_json(HTTPStatus.OK, {'ok': True})
                    return

            self.send_json(HTTPStatus.METHOD_NOT_ALLOWED, {'error': 'method not allowed'})

        do_PATCH = do_POST

    return Handler


class PocketlyHTTPServer(ThreadingHTTPServer):
    db: Database
    store: Store
    push_store: PushStore
    auth_service: AuthService
    _stop_event: threading.Event

    def server_close(self) -> None:
        if hasattr(self, '_stop_event'):
            self._stop_event.set()
        super().server_close()
        if hasattr(self, 'db'):
            self.db.close()


def make_server(
    host: str,
    port: int,
    data_dir: Path,
    key: str = '',
    sender=send_web_push,
    start_dispatcher: bool = True,
    token_secret: Optional[str] = None,
    secure_cookies: bool = True,
) -> PocketlyHTTPServer:
    if key and len(key) < MIN_KEY_LENGTH:
        raise ValueError(f'POCKETLY_SYNC_KEY deve avere almeno {MIN_KEY_LENGTH} caratteri')
    db = Database(data_dir)
    store = Store(data_dir, db=db)
    push_store = PushStore(data_dir, sender=sender, db=db)
    auth_service = AuthService(db, token_secret=token_secret)
    failures = Failures()
    auth_failures = DualRateLimiter(max_failures=MAX_FAILURES, window_seconds=FAILURE_WINDOW_SECONDS)
    srv = PocketlyHTTPServer(
        (host, port),
        make_handler(
            store,
            push_store,
            key,
            failures,
            auth_service=auth_service,
            auth_failures=auth_failures,
            secure_cookies=secure_cookies,
        ),
    )
    srv.db = db
    srv.store = store
    srv.push_store = push_store
    srv.auth_service = auth_service
    srv._stop_event = threading.Event()

    if start_dispatcher:
        def _loop():
            while not srv._stop_event.wait(DISPATCH_INTERVAL_SECONDS):
                try:
                    push_store.dispatch_due()
                except Exception as e:
                    sys.stderr.write(f'push dispatcher error: {e}\n')

        t = threading.Thread(target=_loop, name='pocketly-push-dispatcher', daemon=True)
        t.start()

    return srv


def main(argv: Optional[list[str]] = None) -> int:
    cli_args = sys.argv[1:] if argv is None else argv
    if has_cli_action(cli_args):
        return run_cli(cli_args)

    key = os.environ.get('POCKETLY_SYNC_KEY', '').strip()
    token_secret = os.environ.get('POCKETLY_TOKEN_SECRET', '').strip() or None
    host = os.environ.get('POCKETLY_HOST', '127.0.0.1')
    port = int(os.environ.get('POCKETLY_PORT', '8787'))
    data_dir = Path(os.environ.get('POCKETLY_DATA_DIR', '/var/lib/pocketly'))

    if not key and not token_secret:
        with Database(data_dir) as check_db:
            has_existing_users = check_db.has_users()
        if not has_existing_users:
            print('POCKETLY_SYNC_KEY non impostata: il server non parte senza chiave.', file=sys.stderr)
            return 2

    try:
        server = make_server(host, port, data_dir, key, token_secret=token_secret)
    except ValueError as e:
        print(e, file=sys.stderr)
        return 2
    print(f'Pocketly sync in ascolto su {host}:{port}, dati in {data_dir}', file=sys.stderr)
    subject = get_vapid_subject()
    problem = vapid_subject_problem(subject)
    if problem:
        print(
            f'ATTENZIONE notifiche: mittente VAPID "{subject}": {problem}. '
            'Imposta POCKETLY_VAPID_SUBJECT=mailto:indirizzo-vero in /etc/pocketly/sync.env e riavvia il servizio.',
            file=sys.stderr,
        )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
