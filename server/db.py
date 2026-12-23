"""Persistenza SQLite WAL multi-tenant e migrazione zero-data-loss da JSON legacy."""
from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Optional

try:
    from server.webpush import generate_vapid_keys
except ImportError:
    from webpush import generate_vapid_keys  # type: ignore[no-redef]

logger = logging.getLogger('pocketly.db')

DB_FILENAME = 'pocketly.db'
SCHEMA_VERSION = 1
LEGACY_VAULT_ID = 'legacy-default'
HISTORY_KEEP = 30

_HISTORY_FILE_RE = re.compile(r'^v(\d+)\.json$')


class PushDataError(RuntimeError):
    """`push.json` esiste ma non si può leggere: le notifiche restano ferme finché il file non viene sistemato."""


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def _archive_path(src: Path, target_name: str) -> Path:
    """Archivia un file o una directory legacy senza sovrascrivere eventuali archivi precedenti."""
    target = src.parent / target_name
    if not target.exists():
        os.replace(src, target)
        return target
    ts = int(time.time())
    candidate = src.parent / f'{target_name}.{ts}'
    suffix = 1
    while candidate.exists():
        candidate = src.parent / f'{target_name}.{ts}-{suffix}'
        suffix += 1
    os.replace(src, candidate)
    return candidate


def _archive_history_dir(history_dir: Path) -> None:
    """Sposta i file di `history/` in `history-legacy/` senza mai cancellarli né sovrascriverli."""
    legacy_dir = history_dir.parent / 'history-legacy'
    if not legacy_dir.exists():
        os.replace(history_dir, legacy_dir)
        return
    for entry in sorted(history_dir.iterdir()):
        dest = legacy_dir / entry.name
        if not dest.exists():
            os.replace(entry, dest)
        else:
            ts = int(time.time())
            candidate = legacy_dir / f'{entry.name}.{ts}'
            suffix = 1
            while candidate.exists():
                candidate = legacy_dir / f'{entry.name}.{ts}-{suffix}'
                suffix += 1
            os.replace(entry, candidate)
    try:
        history_dir.rmdir()
    except OSError:
        pass


_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    kdf_salt TEXT NOT NULL,
    kdf_iterations INTEGER NOT NULL,
    auth_verifier TEXT NOT NULL,
    public_key TEXT NOT NULL,
    encrypted_private_key TEXT NOT NULL,
    encrypted_recovery_blob TEXT,
    created_at TEXT NOT NULL,
    disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS invites (
    id TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    expires_at TEXT NOT NULL,
    used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    used_at TEXT,
    revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS password_resets (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    refresh_hash TEXT NOT NULL UNIQUE,
    token_family TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_token_family ON sessions(token_family);

CREATE TABLE IF NOT EXISTS vaults (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('personal', 'shared', 'legacy')),
    name TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_members (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
    wrapped_dek TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    added_at TEXT NOT NULL,
    PRIMARY KEY (vault_id, user_id)
);

CREATE TABLE IF NOT EXISTS vault_invites (
    id TEXT PRIMARY KEY,
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    invited_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    invited_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ephemeral_pub TEXT NOT NULL,
    wrapped_dek TEXT NOT NULL,
    key_version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined', 'revoked')),
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_invites_invited_user ON vault_invites(invited_user_id);

CREATE TABLE IF NOT EXISTS sync_state (
    vault_id TEXT PRIMARY KEY REFERENCES vaults(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    updated_at TEXT,
    payload_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_history (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (vault_id, version)
);

CREATE TABLE IF NOT EXISTS push_meta (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_devices (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    -- Preferenze del dispositivo: servono a chi compone le notifiche per lui. NULL = non dichiarate.
    discreet INTEGER,
    locale TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (vault_id, device_id)
);

CREATE TABLE IF NOT EXISTS push_schedule (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    fire_at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (vault_id, id, device_id),
    FOREIGN KEY (vault_id, device_id) REFERENCES push_devices(vault_id, device_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_push_schedule_fire_at ON push_schedule(fire_at);

CREATE TABLE IF NOT EXISTS push_sent (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    sent_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, item_key)
);
CREATE INDEX IF NOT EXISTS idx_push_sent_sent_at ON push_sent(sent_at);
"""


class Database:
    """Gestore connessioni SQLite in modalità WAL con transazioni serializzate intra-processo."""

    def __init__(self, data_dir: Path):
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / DB_FILENAME
        self._local = threading.local()
        self._conns: list[sqlite3.Connection] = []
        self._conns_lock = threading.Lock()
        self._write_lock = threading.RLock()
        self._init_schema()

    def _configure_connection(self, conn: sqlite3.Connection, ensure_wal: bool = False) -> None:
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA busy_timeout=5000;')
        conn.execute('PRAGMA foreign_keys=ON;')
        conn.execute('PRAGMA synchronous=NORMAL;')
        if ensure_wal:
            mode_row = conn.execute('PRAGMA journal_mode;').fetchone()
            current_mode = str(mode_row[0]).lower() if mode_row else ''
            if current_mode != 'wal':
                conn.execute('PRAGMA journal_mode=WAL;')

    def connection(self) -> sqlite3.Connection:
        conn: Optional[sqlite3.Connection] = getattr(self._local, 'conn', None)
        if conn is None:
            conn = sqlite3.connect(
                str(self.db_path),
                timeout=30.0,
                isolation_level=None,
                check_same_thread=False,
            )
            self._configure_connection(conn, ensure_wal=False)
            self._local.conn = conn
            with self._conns_lock:
                self._conns.append(conn)
        return conn

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._write_lock:
            conn = self.connection()
            conn.execute('BEGIN IMMEDIATE')
            try:
                yield conn
            except BaseException:
                try:
                    conn.execute('ROLLBACK')
                except sqlite3.Error:
                    pass
                raise
            else:
                conn.execute('COMMIT')

    def _init_schema(self) -> None:
        with self._write_lock:
            conn = self.connection()
            self._configure_connection(conn, ensure_wal=True)
            conn.executescript(_SCHEMA_SQL)
        with self.transaction() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO schema_meta(key, value) VALUES ('schema_version', ?)",
                (str(SCHEMA_VERSION),),
            )
            self._ensure_vault_unlocked(conn, LEGACY_VAULT_ID, kind='legacy', name='Legacy')
        try:
            if self.db_path.exists():
                os.chmod(self.db_path, 0o600)
        except OSError:
            pass

    def save_sync_unlocked(
        self,
        conn: sqlite3.Connection,
        vault_id: str,
        base_version: int,
        payload_json: str,
        history_keep: int = HISTORY_KEEP,
    ) -> tuple[bool, int]:
        """Salva lo snapshot di un vault dentro la transazione di chi chiama. Vedi `Store.save`."""
        row = conn.execute(
            'SELECT version, payload_json FROM sync_state WHERE vault_id = ?',
            (vault_id,),
        ).fetchone()
        current_version = int(row['version']) if row is not None else 0
        if base_version != current_version:
            return False, current_version

        self._ensure_vault_unlocked(conn, vault_id)
        if row is not None:
            # La versione precedente resta nello storico del vault: è un blob cifrato recuperabile in emergenza.
            conn.execute(
                'INSERT OR REPLACE INTO sync_history(vault_id, version, payload_json) VALUES (?, ?, ?)',
                (vault_id, current_version, row['payload_json']),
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
                (vault_id, vault_id, history_keep),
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
            (vault_id, new_version, utc_now_iso(), payload_json),
        )
        return True, new_version

    @staticmethod
    def _ensure_vault_unlocked(
        conn: sqlite3.Connection,
        vault_id: str,
        kind: str = 'personal',
        name: str = '',
        created_by: Optional[str] = None,
        key_version: int = 1,
    ) -> None:
        conn.execute(
            """
            INSERT OR IGNORE INTO vaults(id, kind, name, key_version, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (vault_id, kind, name or vault_id, key_version, created_by, utc_now_iso()),
        )

    def ensure_vault(
        self,
        vault_id: str,
        kind: str = 'personal',
        name: str = '',
        created_by: Optional[str] = None,
        key_version: int = 1,
    ) -> None:
        with self.transaction() as conn:
            self._ensure_vault_unlocked(
                conn,
                vault_id=vault_id,
                kind=kind,
                name=name,
                created_by=created_by,
                key_version=key_version,
            )

    def has_users(self) -> bool:
        row = self.connection().execute('SELECT 1 FROM users LIMIT 1').fetchone()
        return row is not None

    def ensure_vapid_keys(self) -> dict[str, str]:
        row = self.connection().execute("SELECT value_json FROM push_meta WHERE key = 'vapid'").fetchone()
        if row is not None:
            return json.loads(row['value_json'])
        with self.transaction() as conn:
            row = conn.execute("SELECT value_json FROM push_meta WHERE key = 'vapid'").fetchone()
            if row is not None:
                return json.loads(row['value_json'])
            vapid = generate_vapid_keys()
            conn.execute(
                "INSERT INTO push_meta(key, value_json) VALUES ('vapid', ?)",
                (json.dumps(vapid, ensure_ascii=False, separators=(',', ':')),),
            )
            return vapid

    def migrate_legacy_sync(self) -> bool:
        """Importa in modo atomico `current.json` e `history/v*.json` senza cancellare i file legacy."""
        current_file = self.data_dir / 'current.json'
        history_dir = self.data_dir / 'history'
        history_files: list[tuple[int, Path]] = []
        if history_dir.is_dir():
            for p in history_dir.iterdir():
                if not p.is_file():
                    continue
                m = _HISTORY_FILE_RE.match(p.name)
                if m:
                    history_files.append((int(m.group(1)), p))
            history_files.sort(key=lambda item: item[0])

        has_current = current_file.is_file()
        if not has_current and not history_files:
            return False

        current_data: Optional[dict] = None
        if has_current:
            with open(current_file, encoding='utf-8') as f:
                raw_current = json.load(f)
            if (
                not isinstance(raw_current, dict)
                or not isinstance(raw_current.get('version'), int)
                or isinstance(raw_current.get('version'), bool)
                or 'payload' not in raw_current
            ):
                raise ValueError(f'legacy sync file {current_file} has invalid structure')
            current_data = raw_current

        parsed_history: list[tuple[int, dict]] = []
        for version, path in history_files:
            with open(path, encoding='utf-8') as f:
                payload = json.load(f)
            if not isinstance(payload, dict):
                raise ValueError(f'legacy history file {path} has invalid structure')
            parsed_history.append((version, payload))

        with self.transaction() as conn:
            self._ensure_vault_unlocked(conn, LEGACY_VAULT_ID, kind='legacy', name='Legacy')
            if current_data is not None:
                version = current_data['version']
                payload = current_data.get('payload')
                existing = conn.execute(
                    'SELECT 1 FROM sync_state WHERE vault_id = ?',
                    (LEGACY_VAULT_ID,),
                ).fetchone()
                if existing is None and payload is not None and version > 0:
                    conn.execute(
                        """
                        INSERT INTO sync_state(vault_id, version, updated_at, payload_json)
                        VALUES (?, ?, ?, ?)
                        """,
                        (
                            LEGACY_VAULT_ID,
                            version,
                            current_data.get('updatedAt'),
                            json.dumps(payload, ensure_ascii=False, separators=(',', ':')),
                        ),
                    )
            for version, payload in parsed_history:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO sync_history(vault_id, version, payload_json)
                    VALUES (?, ?, ?)
                    """,
                    (
                        LEGACY_VAULT_ID,
                        version,
                        json.dumps(payload, ensure_ascii=False, separators=(',', ':')),
                    ),
                )

        if has_current and current_file.exists():
            _archive_path(current_file, 'current.json.migrated')
        if history_dir.is_dir():
            _archive_history_dir(history_dir)
        return True

    def migrate_legacy_push(self) -> bool:
        """Importa `push.json` in SQLite archiviandolo in `push.json.migrated`. Lascia intatto `push.json` se corrotto."""
        push_file = self.data_dir / 'push.json'
        if not push_file.exists():
            self.ensure_vapid_keys()
            return False

        try:
            with open(push_file, encoding='utf-8') as f:
                data = json.load(f)
        except Exception as e:
            logger.error('push.json esiste ma non è leggibile o decodificabile: %s', e)
            raise PushDataError(f'push data file {push_file} is corrupted: {e}') from e

        vapid = data.get('vapid') if isinstance(data, dict) else None
        if (
            not isinstance(data, dict)
            or not isinstance(vapid, dict)
            or not isinstance(vapid.get('publicKey'), str)
            or not vapid.get('publicKey')
            or not isinstance(vapid.get('d'), str)
            or not vapid.get('d')
        ):
            logger.error('push.json non contiene una struttura valida (manca vapid o chiavi incomplete)')
            raise PushDataError(f'push data file {push_file} has invalid structure')

        vapid_clean = {'publicKey': vapid['publicKey'], 'd': vapid['d']}
        raw_devices = data.get('devices') if isinstance(data.get('devices'), dict) else {}
        raw_schedule = data.get('schedule') if isinstance(data.get('schedule'), list) else []
        raw_sent = data.get('sent') if isinstance(data.get('sent'), dict) else {}

        with self.transaction() as conn:
            self._ensure_vault_unlocked(conn, LEGACY_VAULT_ID, kind='legacy', name='Legacy')
            has_existing_devices = conn.execute('SELECT 1 FROM push_devices LIMIT 1').fetchone() is not None
            vapid_json = json.dumps(vapid_clean, ensure_ascii=False, separators=(',', ':'))
            if not has_existing_devices:
                conn.execute(
                    "INSERT OR REPLACE INTO push_meta(key, value_json) VALUES ('vapid', ?)",
                    (vapid_json,),
                )
            else:
                conn.execute(
                    "INSERT OR IGNORE INTO push_meta(key, value_json) VALUES ('vapid', ?)",
                    (vapid_json,),
                )

            known_devices = {
                row['device_id']
                for row in conn.execute(
                    'SELECT device_id FROM push_devices WHERE vault_id = ?',
                    (LEGACY_VAULT_ID,),
                ).fetchall()
            }
            for key, dev in raw_devices.items():
                if not isinstance(dev, dict):
                    continue
                dev_id = dev.get('deviceId') or key
                endpoint = dev.get('endpoint')
                p256dh = dev.get('p256dh')
                auth = dev.get('auth')
                if not all(isinstance(v, str) and v for v in (dev_id, endpoint, p256dh, auth)):
                    continue
                updated_at = dev.get('updatedAt')
                if not isinstance(updated_at, str) or not updated_at:
                    updated_at = utc_now_iso()
                conn.execute(
                    """
                    INSERT OR IGNORE INTO push_devices(vault_id, device_id, user_id, endpoint, p256dh, auth, updated_at)
                    VALUES (?, ?, NULL, ?, ?, ?, ?)
                    """,
                    (LEGACY_VAULT_ID, dev_id, endpoint, p256dh, auth, updated_at),
                )
                known_devices.add(dev_id)

            for item in raw_schedule:
                if not isinstance(item, dict):
                    continue
                rem_id = item.get('id')
                dev_id = item.get('deviceId')
                fire_at = item.get('fireAt')
                payload = item.get('payload')
                if (
                    not isinstance(rem_id, str)
                    or not isinstance(dev_id, str)
                    or dev_id not in known_devices
                    or not isinstance(fire_at, int)
                    or isinstance(fire_at, bool)
                    or not isinstance(payload, str)
                ):
                    continue
                conn.execute(
                    """
                    INSERT OR IGNORE INTO push_schedule(vault_id, id, device_id, fire_at, payload)
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (LEGACY_VAULT_ID, rem_id, dev_id, fire_at, payload),
                )

            for item_key, sent_at in raw_sent.items():
                if not isinstance(item_key, str) or not isinstance(sent_at, int) or isinstance(sent_at, bool):
                    continue
                conn.execute(
                    """
                    INSERT OR IGNORE INTO push_sent(vault_id, item_key, sent_at)
                    VALUES (?, ?, ?)
                    """,
                    (LEGACY_VAULT_ID, item_key, sent_at),
                )

        if push_file.exists():
            _archive_path(push_file, 'push.json.migrated')
        return True

    def close(self) -> None:
        with self._conns_lock:
            conns = list(self._conns)
            self._conns.clear()
        for conn in conns:
            try:
                conn.close()
            except sqlite3.Error:
                pass
        self._local = threading.local()

    def __enter__(self) -> 'Database':
        return self

    def __exit__(self, *_args) -> None:
        self.close()
