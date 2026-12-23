"""Motore di autenticazione Zero-Knowledge, sessioni HttpOnly revocabili e CSRF (PKT-25.5)."""
from __future__ import annotations

import base64
import hashlib
import hmac
import http.cookies
import json
import re
import secrets
import threading
import time
import urllib.parse
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Mapping, Optional

try:
    from server.db import Database, utc_now_iso
    from server.webpush import b64url_decode, b64url_encode
except ImportError:
    from db import Database, utc_now_iso  # type: ignore[no-redef]
    from webpush import b64url_decode, b64url_encode  # type: ignore[no-redef]

USERNAME_RE = re.compile(r'^[a-z0-9._-]{3,32}$')

DEFAULT_KDF_ALGORITHM = 'PBKDF2-SHA256'
DEFAULT_KDF_ITERATIONS = 600000
MIN_KDF_ITERATIONS = 100000
MAX_KDF_ITERATIONS = 5000000

SCRYPT_N = 16384
SCRYPT_R = 8
SCRYPT_P = 1
SCRYPT_DKLEN = 32

ACCESS_TOKEN_TTL_SECONDS = 15 * 60
REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600
REFRESH_COOKIE_NAME = 'pocketly_refresh'
CLIENT_CSRF_HEADER = 'X-Pocketly-Client'
CLIENT_CSRF_VALUE = '1'
MIN_TOKEN_SECRET_LENGTH = 32

_DUMMY_SALT = b'\x00' * 16


class AuthError(Exception):
    """Errore di autenticazione o autorizzazione con codice HTTP associato."""

    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class ValidationError(AuthError):
    def __init__(self, message: str = 'invalid request', code: str = 'invalid_request'):
        super().__init__(400, code, message)


class InvalidCredentialsError(AuthError):
    def __init__(self, message: str = 'invalid credentials', code: str = 'invalid_credentials'):
        super().__init__(401, code, message)


class RefreshReuseError(AuthError):
    def __init__(self, message: str = 'refresh token reuse detected'):
        super().__init__(401, 'token_reused', message)


class InviteError(AuthError):
    def __init__(self, message: str = 'invalid or expired invite', status: int = 400):
        super().__init__(status, 'invalid_invite', message)


class ResetTokenError(AuthError):
    def __init__(self, message: str = 'invalid or expired reset token', status: int = 400):
        super().__init__(status, 'invalid_reset_token', message)


class ConflictError(AuthError):
    def __init__(self, message: str = 'resource conflict', code: str = 'conflict'):
        super().__init__(409, code, message)


class ForbiddenError(AuthError):
    def __init__(self, message: str = 'forbidden', code: str = 'forbidden'):
        super().__init__(403, code, message)


class NotFoundError(AuthError):
    def __init__(self, message: str = 'not found', code: str = 'not_found'):
        super().__init__(404, code, message)


@dataclass(frozen=True)
class AccessTokenClaims:
    user_id: str
    session_id: str
    device_id: str
    role: str
    exp: int


def normalize_username(raw: object) -> Optional[str]:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip().lower()
    return cleaned if USERNAME_RE.fullmatch(cleaned) else None


def decode_b64_fixed(value: object, expected_len: int) -> Optional[bytes]:
    return decode_b64_range(value, expected_len, expected_len)


def decode_b64_range(value: object, min_len: int, max_len: int) -> Optional[bytes]:
    if not isinstance(value, str) or not value or len(value) > 4096:
        return None
    normalized = value.strip().replace('-', '+').replace('_', '/')
    pad = '=' * ((4 - len(normalized) % 4) % 4)
    try:
        raw = base64.b64decode(normalized + pad, validate=True)
    except Exception:
        return None
    return raw if min_len <= len(raw) <= max_len else None


def valid_non_empty_str(value: object, max_len: int = 32768) -> bool:
    return isinstance(value, str) and 1 <= len(value) <= max_len


def valid_device_id(value: object) -> bool:
    return isinstance(value, str) and 8 <= len(value) <= 128


def valid_device_name(value: object) -> bool:
    return isinstance(value, str) and 1 <= len(value.strip()) <= 120


def valid_vault_id(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r'[A-Za-z0-9_-]{3,64}', value))


def sha256_hex(raw: str) -> str:
    return hashlib.sha256(raw.encode('utf-8')).hexdigest()


def hash_auth_key(auth_key: bytes) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(auth_key, salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=SCRYPT_DKLEN)
    return f'scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${b64url_encode(salt)}${b64url_encode(dk)}'


def verify_auth_key(auth_key: bytes, stored_verifier: str) -> bool:
    parts = stored_verifier.split('$')
    if len(parts) != 6 or parts[0] != 'scrypt':
        return False
    try:
        n = int(parts[1])
        r = int(parts[2])
        p = int(parts[3])
        salt = b64url_decode(parts[4])
        expected = b64url_decode(parts[5])
    except Exception:
        return False
    if n <= 1 or r <= 0 or p <= 0 or not expected:
        return False
    computed = hashlib.scrypt(auth_key, salt=salt, n=n, r=r, p=p, dklen=len(expected))
    return hmac.compare_digest(computed, expected)


def _dummy_scrypt(auth_key: bytes) -> None:
    hashlib.scrypt(auth_key, salt=_DUMMY_SALT, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=SCRYPT_DKLEN)


def _iso_after(seconds: int, now_dt: Optional[datetime] = None) -> str:
    base = now_dt if now_dt is not None else datetime.now(timezone.utc)
    return (base + timedelta(seconds=seconds)).isoformat(timespec='seconds')


def _is_expired(iso_str: str, now_dt: Optional[datetime] = None) -> bool:
    try:
        target = datetime.fromisoformat(iso_str)
    except ValueError:
        return True
    if target.tzinfo is None:
        target = target.replace(tzinfo=timezone.utc)
    current = now_dt if now_dt is not None else datetime.now(timezone.utc)
    return target <= current


def _get_header(headers: Mapping[str, str], name: str) -> str:
    val = headers.get(name)
    if val is not None:
        return val
    target = name.lower()
    for k, v in headers.items():
        if k.lower() == target:
            return v
    return ''


def verify_csrf_origin_and_header(headers: Mapping[str, str]) -> bool:
    """
    Protezione CSRF per endpoint cookie (`/api/auth/refresh`, `/api/auth/logout`):
    richiede `X-Pocketly-Client: 1` e confronto stretto `Origin` vs `Host` (mai fallback su `Referer`).
    """
    if _get_header(headers, CLIENT_CSRF_HEADER).strip() != CLIENT_CSRF_VALUE:
        return False
    origin_raw = _get_header(headers, 'Origin').strip()
    host_raw = _get_header(headers, 'Host').strip()
    if not origin_raw or not host_raw or ' ' in host_raw or '/' in host_raw or '@' in host_raw:
        return False

    try:
        origin = urllib.parse.urlsplit(origin_raw)
        host = urllib.parse.urlsplit(f'//{host_raw}')
    except ValueError:
        return False

    if origin.scheme not in ('http', 'https') or not origin.hostname or not host.hostname:
        return False
    if origin.path not in ('', '/') or origin.query or origin.fragment:
        return False
    if host.path or host.query or host.fragment:
        return False

    default_port = 443 if origin.scheme == 'https' else 80
    try:
        origin_port = origin.port if origin.port is not None else default_port
        host_port = host.port if host.port is not None else default_port
    except ValueError:
        return False

    return origin.hostname.lower() == host.hostname.lower() and origin_port == host_port


def extract_refresh_cookie(cookie_header: Optional[str]) -> Optional[str]:
    if not cookie_header:
        return None
    jar = http.cookies.SimpleCookie()
    try:
        jar.load(cookie_header)
    except http.cookies.CookieError:
        return None
    morsel = jar.get(REFRESH_COOKIE_NAME)
    if morsel is None or not morsel.value:
        return None
    return morsel.value


def format_refresh_cookie(
    token: str,
    max_age: int = REFRESH_TOKEN_TTL_SECONDS,
    secure: bool = True,
) -> str:
    parts = [
        f'{REFRESH_COOKIE_NAME}={token}',
        'HttpOnly',
        'SameSite=Strict',
        'Path=/api/auth',
        f'Max-Age={max(0, int(max_age))}',
    ]
    if secure:
        parts.append('Secure')
    return '; '.join(parts)


def format_clear_refresh_cookie(secure: bool = True) -> str:
    return format_refresh_cookie('', max_age=0, secure=secure)


_CLIENT_VAULT_ID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')


class DualRateLimiter:
    """
    Rate limiter a doppio asse (IP + username) in memoria con pruning automatico.

    La soglia per solo username è molto più alta di quella per IP: serve contro i tentativi distribuiti, ma non
    deve bastare a chiunque conosca uno username per chiuderne fuori il proprietario.
    """

    USERNAME_FACTOR = 10

    def __init__(
        self,
        max_failures: int = 10,
        window_seconds: int = 15 * 60,
        prune_threshold: int = 256,
    ):
        self.max_failures = max_failures
        self.window_seconds = window_seconds
        self.prune_threshold = prune_threshold
        self.lock = threading.Lock()
        self._entries: dict[str, list[float]] = {}

    def _keys(self, ip: str, username: Optional[str] = None) -> list[str]:
        keys = [f'ip:{ip}']
        norm_user = normalize_username(username) if username else None
        if norm_user:
            keys.append(f'user:{norm_user}')
        return keys

    def _prune_unlocked(self, now: float) -> None:
        if len(self._entries) <= self.prune_threshold:
            return
        cutoff = now - self.window_seconds
        stale_keys: list[str] = []
        for k, timestamps in self._entries.items():
            recent = [t for t in timestamps if t > cutoff]
            if recent:
                self._entries[k] = recent
            else:
                stale_keys.append(k)
        for k in stale_keys:
            self._entries.pop(k, None)

    def blocked(self, ip: str, username: Optional[str] = None) -> bool:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        with self.lock:
            self._prune_unlocked(now)
            for key in self._keys(ip, username):
                recent = [t for t in self._entries.get(key, []) if t > cutoff]
                if recent:
                    self._entries[key] = recent
                else:
                    self._entries.pop(key, None)
                limit = self.max_failures * (self.USERNAME_FACTOR if key.startswith('user:') else 1)
                if len(recent) >= limit:
                    return True
            return False

    def add(self, ip: str, username: Optional[str] = None) -> None:
        now = time.monotonic()
        with self.lock:
            for key in self._keys(ip, username):
                self._entries.setdefault(key, []).append(now)
            self._prune_unlocked(now)


class AuthService:
    """Servizio applicativo per account, KDF params, sessioni HttpOnly revocabili e multi-vault."""

    def __init__(self, db: Database, token_secret: Optional[str] = None):
        self.db = db
        self._secret_bytes = self._resolve_secret(token_secret)
        self._access_key = hmac.new(self._secret_bytes, b'pocketly-access-token-v1', hashlib.sha256).digest()
        self._pepper = hmac.new(self._secret_bytes, b'pocketly-kdf-pepper-v1', hashlib.sha256).digest()
        self._revoked_lock = threading.Lock()
        self._revoked_sessions: dict[str, float] = {}

    def _resolve_secret(self, token_secret: Optional[str]) -> bytes:
        if token_secret is not None:
            cleaned = token_secret.strip()
            if len(cleaned) < MIN_TOKEN_SECRET_LENGTH:
                raise ValueError(f'POCKETLY_TOKEN_SECRET deve avere almeno {MIN_TOKEN_SECRET_LENGTH} caratteri')
            return cleaned.encode('utf-8')
        row = self.db.connection().execute("SELECT value FROM schema_meta WHERE key = 'auth_token_secret'").fetchone()
        if row is not None and len(row['value']) >= MIN_TOKEN_SECRET_LENGTH:
            return str(row['value']).encode('utf-8')
        with self.db.transaction() as conn:
            row = conn.execute("SELECT value FROM schema_meta WHERE key = 'auth_token_secret'").fetchone()
            if row is not None and len(row['value']) >= MIN_TOKEN_SECRET_LENGTH:
                return str(row['value']).encode('utf-8')
            generated = secrets.token_urlsafe(48)
            conn.execute(
                "INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('auth_token_secret', ?)",
                (generated,),
            )
            return generated.encode('utf-8')

    def _cache_revoked(self, session_ids: list[str], ttl_seconds: int = ACCESS_TOKEN_TTL_SECONDS) -> None:
        if not session_ids:
            return
        now = time.monotonic()
        until = now + ttl_seconds
        with self._revoked_lock:
            if len(self._revoked_sessions) > 512:
                expired = [sid for sid, exp in self._revoked_sessions.items() if exp <= now]
                for sid in expired:
                    self._revoked_sessions.pop(sid, None)
            for sid in session_ids:
                self._revoked_sessions[sid] = until

    def _is_cached_revoked(self, session_id: str) -> bool:
        now = time.monotonic()
        with self._revoked_lock:
            exp = self._revoked_sessions.get(session_id)
            if exp is None:
                return False
            if exp <= now:
                self._revoked_sessions.pop(session_id, None)
                return False
            return True

    def is_accounts_mode(self, legacy_key: str = '') -> bool:
        return self.db.has_users() or not bool(legacy_key)

    def get_kdf_params(self, raw_username: object) -> dict:
        username = normalize_username(raw_username)
        if username is None:
            raise ValidationError('invalid username', code='invalid_username')
        row = self.db.connection().execute(
            'SELECT kdf_salt, kdf_iterations FROM users WHERE username = ? AND disabled_at IS NULL',
            (username,),
        ).fetchone()
        if row is not None:
            return {
                'kdf': DEFAULT_KDF_ALGORITHM,
                'iterations': int(row['kdf_iterations']),
                'salt': row['kdf_salt'],
            }
        synthetic = hmac.new(self._pepper, username.encode('utf-8'), hashlib.sha256).digest()[:16]
        return {
            'kdf': DEFAULT_KDF_ALGORITHM,
            'iterations': DEFAULT_KDF_ITERATIONS,
            'salt': base64.b64encode(synthetic).decode('ascii'),
        }

    def issue_access_token(
        self,
        user_id: str,
        session_id: str,
        device_id: str,
        role: str,
        now_ts: Optional[int] = None,
    ) -> tuple[str, int]:
        now = int(time.time()) if now_ts is None else now_ts
        exp = now + ACCESS_TOKEN_TTL_SECONDS
        header_b64 = b64url_encode(json.dumps({'typ': 'PKLY', 'alg': 'HS256'}, separators=(',', ':')).encode('utf-8'))
        payload_b64 = b64url_encode(
            json.dumps(
                {
                    'sub': user_id,
                    'sid': session_id,
                    'did': device_id,
                    'role': role,
                    'exp': exp,
                },
                separators=(',', ':'),
            ).encode('utf-8')
        )
        signing_input = f'{header_b64}.{payload_b64}'.encode('ascii')
        sig = hmac.new(self._access_key, signing_input, hashlib.sha256).digest()
        return f'{header_b64}.{payload_b64}.{b64url_encode(sig)}', ACCESS_TOKEN_TTL_SECONDS

    def verify_access_token(self, token: str, now_ts: Optional[int] = None) -> Optional[AccessTokenClaims]:
        if not isinstance(token, str) or token.count('.') != 2:
            return None
        header_b64, payload_b64, sig_b64 = token.split('.')
        signing_input = f'{header_b64}.{payload_b64}'.encode('ascii')
        expected_sig = hmac.new(self._access_key, signing_input, hashlib.sha256).digest()
        try:
            given_sig = b64url_decode(sig_b64)
        except Exception:
            return None
        if not hmac.compare_digest(expected_sig, given_sig):
            return None
        try:
            payload = json.loads(b64url_decode(payload_b64))
        except Exception:
            return None
        if not isinstance(payload, dict):
            return None
        user_id = payload.get('sub')
        session_id = payload.get('sid')
        device_id = payload.get('did')
        role = payload.get('role')
        exp = payload.get('exp')
        if (
            not isinstance(user_id, str)
            or not isinstance(session_id, str)
            or not isinstance(device_id, str)
            or role not in ('admin', 'member')
            or not isinstance(exp, int)
            or isinstance(exp, bool)
        ):
            return None

        now = int(time.time()) if now_ts is None else now_ts
        if exp <= now:
            return None
        if self._is_cached_revoked(session_id):
            return None

        row = self.db.connection().execute(
            """
            SELECT s.revoked_at, s.expires_at, u.role AS user_role, u.disabled_at
            FROM sessions s
            JOIN users u ON u.id = s.user_id
            WHERE s.id = ? AND s.user_id = ?
            """,
            (session_id, user_id),
        ).fetchone()
        if row is None or row['revoked_at'] is not None or row['disabled_at'] is not None or _is_expired(row['expires_at']):
            self._cache_revoked([session_id])
            return None

        return AccessTokenClaims(
            user_id=user_id,
            session_id=session_id,
            device_id=device_id,
            role=row['user_role'],
            exp=exp,
        )

    def create_invite(
        self,
        role: str = 'member',
        ttl_hours: int = 24,
        created_by: Optional[str] = None,
    ) -> dict:
        if role not in ('admin', 'member'):
            raise ValidationError('invalid invite role')
        if not isinstance(ttl_hours, int) or isinstance(ttl_hours, bool) or not (1 <= ttl_hours <= 168):
            raise ValidationError('ttlHours must be between 1 and 168')
        invite_id = str(uuid.uuid4())
        code = secrets.token_urlsafe(18)
        code_hash = sha256_hex(code)
        expires_at = _iso_after(ttl_hours * 3600)
        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO invites(id, code_hash, created_by, role, expires_at, used_by, used_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL)
                """,
                (invite_id, code_hash, created_by, role, expires_at),
            )
        return {
            'id': invite_id,
            'code': code,
            'role': role,
            'expiresAt': expires_at,
        }

    def list_invites(self) -> list[dict]:
        rows = self.db.connection().execute(
            """
            SELECT i.id, i.role, i.expires_at, i.used_at, i.revoked_at, u.username AS used_by_username
            FROM invites i
            LEFT JOIN users u ON u.id = i.used_by
            ORDER BY i.expires_at DESC
            """
        ).fetchall()
        now = datetime.now(timezone.utc)
        out: list[dict] = []
        for row in rows:
            if row['revoked_at'] is not None:
                status = 'revoked'
            elif row['used_at'] is not None:
                status = 'used'
            elif _is_expired(row['expires_at'], now):
                status = 'expired'
            else:
                status = 'active'
            out.append(
                {
                    'id': row['id'],
                    'role': row['role'],
                    'expiresAt': row['expires_at'],
                    'usedAt': row['used_at'],
                    'usedBy': row['used_by_username'],
                    'revokedAt': row['revoked_at'],
                    'status': status,
                }
            )
        return out

    def revoke_invite(self, invite_id: str) -> bool:
        if not isinstance(invite_id, str) or not invite_id:
            return False
        now_iso = utc_now_iso()
        with self.db.transaction() as conn:
            cur = conn.execute(
                'UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL',
                (now_iso, invite_id),
            )
            return cur.rowcount > 0

    def create_password_reset(
        self,
        raw_username: object,
        ttl_hours: int = 1,
        created_by: Optional[str] = None,
    ) -> dict:
        username = normalize_username(raw_username)
        if username is None:
            raise ValidationError('invalid username', code='invalid_username')
        if not isinstance(ttl_hours, int) or isinstance(ttl_hours, bool) or not (1 <= ttl_hours <= 24):
            raise ValidationError('ttlHours must be between 1 and 24')
        user = self.db.connection().execute(
            'SELECT id, username FROM users WHERE username = ? AND disabled_at IS NULL',
            (username,),
        ).fetchone()
        if user is None:
            raise NotFoundError('user not found')

        reset_id = str(uuid.uuid4())
        reset_token = secrets.token_urlsafe(24)
        expires_at = _iso_after(ttl_hours * 3600)
        with self.db.transaction() as conn:
            conn.execute(
                """
                INSERT INTO password_resets(id, user_id, token_hash, created_by, expires_at, used_at)
                VALUES (?, ?, ?, ?, ?, NULL)
                """,
                (reset_id, user['id'], sha256_hex(reset_token), created_by, expires_at),
            )
        return {
            'id': reset_id,
            'username': user['username'],
            'resetToken': reset_token,
            'expiresAt': expires_at,
        }

    def _list_vaults_unlocked(self, conn, user_id: str) -> list[dict]:
        rows = conn.execute(
            """
            SELECT v.id, v.kind, v.name, v.key_version, vm.role, vm.wrapped_dek
            FROM vault_members vm
            JOIN vaults v ON v.id = vm.vault_id
            WHERE vm.user_id = ?
            ORDER BY CASE WHEN v.kind = 'personal' THEN 0 ELSE 1 END, v.created_at ASC, v.id ASC
            """,
            (user_id,),
        ).fetchall()
        return [
            {
                'id': row['id'],
                'kind': row['kind'],
                'name': row['name'],
                'keyVersion': int(row['key_version']),
                'role': row['role'],
                'wrappedDek': row['wrapped_dek'],
            }
            for row in rows
        ]

    def list_user_vaults(self, user_id: str) -> list[dict]:
        return self._list_vaults_unlocked(self.db.connection(), user_id)

    def get_vault_membership(self, user_id: str, vault_id: str) -> Optional[dict]:
        row = self.db.connection().execute(
            """
            SELECT v.id, v.kind, v.name, v.key_version, vm.role, vm.wrapped_dek
            FROM vault_members vm
            JOIN vaults v ON v.id = vm.vault_id
            WHERE vm.user_id = ? AND vm.vault_id = ?
            """,
            (user_id, vault_id),
        ).fetchone()
        if row is None:
            return None
        return {
            'id': row['id'],
            'kind': row['kind'],
            'name': row['name'],
            'keyVersion': int(row['key_version']),
            'role': row['role'],
            'wrappedDek': row['wrapped_dek'],
        }

    def create_vault(
        self,
        user_id: str,
        name: object,
        wrapped_dek: object,
        kind: str = 'shared',
        vault_id: object = None,
    ) -> dict:
        if kind not in ('personal', 'shared'):
            raise ValidationError('invalid vault kind')
        if not isinstance(name, str) or not (1 <= len(name.strip()) <= 80):
            raise ValidationError('invalid vault name')
        if not valid_non_empty_str(wrapped_dek, 4096):
            raise ValidationError('invalid wrappedDek')
        # Il client sceglie l'id quando la busta della DEK è legata all'archivio.
        if vault_id is None:
            vault_id = str(uuid.uuid4())
        elif not isinstance(vault_id, str) or not _CLIENT_VAULT_ID_RE.match(vault_id):
            raise ValidationError('invalid vault id')
        clean_name = name.strip()
        now_iso = utc_now_iso()
        with self.db.transaction() as conn:
            if conn.execute('SELECT 1 FROM vaults WHERE id = ?', (vault_id,)).fetchone() is not None:
                raise ConflictError('vault already exists', 'vault_exists')
            conn.execute(
                """
                INSERT INTO vaults(id, kind, name, key_version, created_by, created_at)
                VALUES (?, ?, ?, 1, ?, ?)
                """,
                (vault_id, kind, clean_name, user_id, now_iso),
            )
            conn.execute(
                """
                INSERT INTO vault_members(vault_id, user_id, role, wrapped_dek, key_version, added_at)
                VALUES (?, ?, 'owner', ?, 1, ?)
                """,
                (vault_id, user_id, wrapped_dek, now_iso),
            )
        return {
            'id': vault_id,
            'kind': kind,
            'name': clean_name,
            'keyVersion': 1,
            'role': 'owner',
            'wrappedDek': wrapped_dek,
        }

    def get_user_public_key(self, raw_username: object) -> dict:
        username = normalize_username(raw_username)
        if not username:
            raise ValidationError('invalid username')
        row = self.db.connection().execute(
            'SELECT id, username, public_key, disabled_at FROM users WHERE username = ?',
            (username,),
        ).fetchone()
        if row is None or row['disabled_at'] is not None:
            raise NotFoundError('user not found')
        return {
            'userId': row['id'],
            'username': row['username'],
            'publicKey': row['public_key'],
        }

    def list_vault_members(self, user_id: str, vault_id: str) -> dict:
        if not valid_vault_id(vault_id):
            raise ValidationError('invalid vaultId')
        conn = self.db.connection()
        vault_row = conn.execute(
            """
            SELECT v.id, v.kind, v.name, v.key_version, vm.role AS my_role
            FROM vault_members vm
            JOIN vaults v ON v.id = vm.vault_id
            WHERE vm.vault_id = ? AND vm.user_id = ?
            """,
            (vault_id, user_id),
        ).fetchone()
        if vault_row is None:
            raise ForbiddenError()

        member_rows = conn.execute(
            """
            SELECT vm.user_id, u.username, u.public_key, vm.role, vm.key_version, vm.added_at
            FROM vault_members vm
            JOIN users u ON u.id = vm.user_id
            WHERE vm.vault_id = ?
            ORDER BY CASE WHEN vm.role = 'owner' THEN 0 ELSE 1 END, vm.added_at ASC, u.username ASC
            """,
            (vault_id,),
        ).fetchall()

        pending_invites: list[dict] = []
        if vault_row['my_role'] == 'owner':
            invite_rows = conn.execute(
                """
                SELECT vi.id, vi.invited_user_id, u.username AS invited_username, vi.key_version, vi.created_at
                FROM vault_invites vi
                JOIN users u ON u.id = vi.invited_user_id
                WHERE vi.vault_id = ? AND vi.status = 'pending' AND vi.key_version = ?
                ORDER BY vi.created_at ASC, vi.id ASC
                """,
                (vault_id, int(vault_row['key_version'])),
            ).fetchall()
            pending_invites = [
                {
                    'id': row['id'],
                    'invitedUserId': row['invited_user_id'],
                    'invitedUsername': row['invited_username'],
                    'keyVersion': int(row['key_version']),
                    'createdAt': row['created_at'],
                }
                for row in invite_rows
            ]

        return {
            'vault': {
                'id': vault_row['id'],
                'kind': vault_row['kind'],
                'name': vault_row['name'],
                'keyVersion': int(vault_row['key_version']),
            },
            'members': [
                {
                    'userId': row['user_id'],
                    'username': row['username'],
                    'publicKey': row['public_key'],
                    'role': row['role'],
                    'keyVersion': int(row['key_version']),
                    'addedAt': row['added_at'],
                }
                for row in member_rows
            ],
            'pendingInvites': pending_invites,
        }

    def create_vault_invite(
        self,
        owner_id: str,
        vault_id: str,
        *,
        username: object,
        ephemeral_pub: object,
        wrapped_dek: object,
        key_version: object,
    ) -> dict:
        if not valid_vault_id(vault_id):
            raise ValidationError('invalid vaultId')
        target_username = normalize_username(username)
        if not target_username:
            raise ValidationError('invalid username')
        if decode_b64_range(ephemeral_pub, 32, 2048) is None:
            raise ValidationError('invalid ephemeralPub')
        if not valid_non_empty_str(wrapped_dek, 4096):
            raise ValidationError('invalid wrappedDek')
        if not isinstance(key_version, int) or isinstance(key_version, bool) or key_version < 1:
            raise ValidationError('invalid keyVersion')

        invite_id = str(uuid.uuid4())
        now_iso = utc_now_iso()
        clean_ephemeral = str(ephemeral_pub).strip()

        with self.db.transaction() as conn:
            vault_row = conn.execute(
                """
                SELECT v.kind, v.key_version, vm.role
                FROM vault_members vm
                JOIN vaults v ON v.id = vm.vault_id
                WHERE vm.vault_id = ? AND vm.user_id = ?
                """,
                (vault_id, owner_id),
            ).fetchone()
            if vault_row is None:
                raise ForbiddenError()
            if vault_row['role'] != 'owner':
                raise ForbiddenError('owner role required')
            if vault_row['kind'] != 'shared':
                raise ValidationError('personal vault cannot be shared')
            if int(vault_row['key_version']) != key_version:
                raise ConflictError('vault key version mismatch', 'key_version_mismatch')

            target = conn.execute(
                'SELECT id, username, disabled_at FROM users WHERE username = ?',
                (target_username,),
            ).fetchone()
            if target is None or target['disabled_at'] is not None:
                raise NotFoundError('user not found')
            if target['id'] == owner_id:
                raise ValidationError('cannot invite yourself')

            existing_member = conn.execute(
                'SELECT 1 FROM vault_members WHERE vault_id = ? AND user_id = ?',
                (vault_id, target['id']),
            ).fetchone()
            if existing_member is not None:
                raise ConflictError('user is already a vault member', 'already_member')

            existing_invite = conn.execute(
                """
                SELECT 1 FROM vault_invites
                WHERE vault_id = ? AND invited_user_id = ? AND status = 'pending'
                """,
                (vault_id, target['id']),
            ).fetchone()
            if existing_invite is not None:
                raise ConflictError('pending invite already exists', 'invite_already_pending')

            conn.execute(
                """
                INSERT INTO vault_invites(
                    id, vault_id, invited_user_id, invited_by, ephemeral_pub,
                    wrapped_dek, key_version, status, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
                """,
                (
                    invite_id,
                    vault_id,
                    target['id'],
                    owner_id,
                    clean_ephemeral,
                    wrapped_dek,
                    key_version,
                    now_iso,
                ),
            )

        return {
            'id': invite_id,
            'vaultId': vault_id,
            'invitedUserId': target['id'],
            'invitedUsername': target['username'],
            'keyVersion': key_version,
            'status': 'pending',
            'createdAt': now_iso,
        }

    def list_received_vault_invites(self, user_id: str) -> list[dict]:
        rows = self.db.connection().execute(
            """
            SELECT vi.id, vi.vault_id, v.name AS vault_name, v.kind AS vault_kind,
                   vi.invited_by, u.username AS invited_by_username,
                   vi.ephemeral_pub, vi.wrapped_dek, vi.key_version, vi.status, vi.created_at
            FROM vault_invites vi
            JOIN vaults v ON v.id = vi.vault_id
            JOIN users u ON u.id = vi.invited_by
            WHERE vi.invited_user_id = ?
              AND vi.status = 'pending'
              AND vi.key_version = v.key_version
            ORDER BY vi.created_at ASC, vi.id ASC
            """,
            (user_id,),
        ).fetchall()
        return [
            {
                'id': row['id'],
                'vaultId': row['vault_id'],
                'vaultName': row['vault_name'],
                'vaultKind': row['vault_kind'],
                'invitedByUserId': row['invited_by'],
                'invitedByUsername': row['invited_by_username'],
                'ephemeralPub': row['ephemeral_pub'],
                'wrappedDek': row['wrapped_dek'],
                'keyVersion': int(row['key_version']),
                'status': row['status'],
                'createdAt': row['created_at'],
            }
            for row in rows
        ]

    def accept_vault_invite(
        self,
        user_id: str,
        vault_id: str,
        invite_id: str,
        *,
        wrapped_dek: object,
    ) -> dict:
        if not valid_vault_id(vault_id):
            raise ValidationError('invalid vaultId')
        if not valid_non_empty_str(invite_id, 128):
            raise ValidationError('invalid inviteId')
        if not valid_non_empty_str(wrapped_dek, 4096):
            raise ValidationError('invalid wrappedDek')

        now_iso = utc_now_iso()
        with self.db.transaction() as conn:
            row = conn.execute(
                """
                SELECT vi.id, vi.invited_user_id, vi.key_version, vi.status,
                       v.kind, v.name, v.key_version AS vault_key_version
                FROM vault_invites vi
                JOIN vaults v ON v.id = vi.vault_id
                WHERE vi.id = ? AND vi.vault_id = ?
                """,
                (invite_id, vault_id),
            ).fetchone()
            if row is None:
                raise NotFoundError('invite not found')
            if row['invited_user_id'] != user_id:
                raise ForbiddenError()
            if row['status'] != 'pending':
                raise ConflictError('invite is no longer pending', 'invite_not_pending')
            if row['kind'] != 'shared':
                raise ValidationError('personal vault cannot be shared')
            if int(row['key_version']) != int(row['vault_key_version']):
                raise ConflictError('vault key version rotated; request a new invite', 'key_version_mismatch')

            existing = conn.execute(
                'SELECT 1 FROM vault_members WHERE vault_id = ? AND user_id = ?',
                (vault_id, user_id),
            ).fetchone()
            if existing is not None:
                raise ConflictError('user is already a vault member', 'already_member')

            key_version = int(row['vault_key_version'])
            conn.execute(
                """
                INSERT INTO vault_members(vault_id, user_id, role, wrapped_dek, key_version, added_at)
                VALUES (?, ?, 'editor', ?, ?, ?)
                """,
                (vault_id, user_id, wrapped_dek, key_version, now_iso),
            )
            conn.execute(
                "UPDATE vault_invites SET status = 'accepted' WHERE id = ?",
                (invite_id,),
            )

        return {
            'id': vault_id,
            'kind': row['kind'],
            'name': row['name'],
            'keyVersion': key_version,
            'role': 'editor',
            'wrappedDek': wrapped_dek,
        }

    def dismiss_vault_invite(self, actor_id: str, vault_id: str, invite_id: str, action: str = 'decline') -> None:
        if not valid_vault_id(vault_id):
            raise ValidationError('invalid vaultId')
        if not valid_non_empty_str(invite_id, 128):
            raise ValidationError('invalid inviteId')
        if action not in ('decline', 'revoke'):
            raise ValidationError('invalid action')

        with self.db.transaction() as conn:
            row = conn.execute(
                """
                SELECT vi.id, vi.invited_user_id, vi.status,
                       (SELECT vm.role FROM vault_members vm WHERE vm.vault_id = vi.vault_id AND vm.user_id = ?) AS actor_role
                FROM vault_invites vi
                WHERE vi.id = ? AND vi.vault_id = ?
                """,
                (actor_id, invite_id, vault_id),
            ).fetchone()
            if row is None:
                raise NotFoundError('invite not found')
            if action == 'decline':
                if row['invited_user_id'] != actor_id:
                    raise ForbiddenError()
                next_status = 'declined'
            else:
                if row['actor_role'] != 'owner':
                    raise ForbiddenError('owner role required')
                next_status = 'revoked'
            if row['status'] != 'pending':
                raise ConflictError('invite is no longer pending', 'invite_not_pending')
            conn.execute('UPDATE vault_invites SET status = ? WHERE id = ?', (next_status, invite_id))

    def remove_vault_member(
        self,
        owner_id: str,
        vault_id: str,
        target_user_id: str,
        *,
        expected_key_version: object,
        member_deks: object,
        snapshot: Optional[dict] = None,
    ) -> dict:
        if not valid_vault_id(vault_id):
            raise ValidationError('invalid vaultId')
        if not valid_non_empty_str(target_user_id, 128):
            raise ValidationError('invalid userId')
        if not isinstance(expected_key_version, int) or isinstance(expected_key_version, bool) or expected_key_version < 1:
            raise ValidationError('invalid expectedKeyVersion')
        if not isinstance(member_deks, dict) or not member_deks:
            raise ValidationError('invalid memberDeks')

        validated_deks: dict[str, str] = {}
        for uid, w_dek in member_deks.items():
            if not valid_non_empty_str(uid, 128) or not valid_non_empty_str(w_dek, 4096):
                raise ValidationError('invalid memberDeks entry')
            validated_deks[uid] = w_dek

        with self.db.transaction() as conn:
            vault_row = conn.execute(
                """
                SELECT v.kind, v.key_version, vm.role
                FROM vault_members vm
                JOIN vaults v ON v.id = vm.vault_id
                WHERE vm.vault_id = ? AND vm.user_id = ?
                """,
                (vault_id, owner_id),
            ).fetchone()
            if vault_row is None:
                raise ForbiddenError()
            if vault_row['role'] != 'owner':
                raise ForbiddenError('owner role required')
            if vault_row['kind'] != 'shared':
                raise ValidationError('cannot remove member from personal vault')
            if int(vault_row['key_version']) != expected_key_version:
                raise ConflictError('vault key version mismatch', 'key_version_mismatch')
            if target_user_id == owner_id:
                raise ValidationError('cannot remove vault owner')

            member_rows = conn.execute(
                'SELECT user_id, role FROM vault_members WHERE vault_id = ?',
                (vault_id,),
            ).fetchall()
            members = {row['user_id']: row['role'] for row in member_rows}
            if target_user_id not in members:
                raise NotFoundError('member not found')
            if members[target_user_id] == 'owner':
                raise ForbiddenError('cannot remove vault owner')

            remaining_ids = set(members.keys()) - {target_user_id}
            if set(validated_deks.keys()) != remaining_ids:
                raise ValidationError('memberDeks must cover all remaining vault members')

            conn.execute(
                'DELETE FROM vault_members WHERE vault_id = ? AND user_id = ?',
                (vault_id, target_user_id),
            )
            conn.execute(
                'DELETE FROM push_devices WHERE vault_id = ? AND user_id = ?',
                (vault_id, target_user_id),
            )
            conn.execute(
                "UPDATE vault_invites SET status = 'revoked' WHERE vault_id = ? AND status = 'pending'",
                (vault_id,),
            )

            next_key_version = expected_key_version + 1
            # I dati sul server vanno ricifrati insieme alla chiave: senza, chi entra dopo non li aprirebbe.
            if snapshot is None:
                if conn.execute('SELECT 1 FROM sync_state WHERE vault_id = ?', (vault_id,)).fetchone() is not None:
                    raise ValidationError('snapshot required to rotate a vault with data')
            else:
                payload = snapshot['payload']
                if payload.get('version') != 2 or payload.get('keyVersion') != next_key_version:
                    raise ValidationError('snapshot must use the new key version')
                payload_json = json.dumps(payload, ensure_ascii=False, separators=(',', ':'))
                saved, _ = self.db.save_sync_unlocked(conn, vault_id, snapshot['baseVersion'], payload_json)
                if not saved:
                    raise ConflictError('sync state changed', 'sync_conflict')
            conn.execute(
                'UPDATE vaults SET key_version = ? WHERE id = ?',
                (next_key_version, vault_id),
            )
            for uid, w_dek in validated_deks.items():
                conn.execute(
                    'UPDATE vault_members SET wrapped_dek = ?, key_version = ? WHERE vault_id = ? AND user_id = ?',
                    (w_dek, next_key_version, vault_id, uid),
                )

        return {
            'vaultId': vault_id,
            'removedUserId': target_user_id,
            'keyVersion': next_key_version,
            'wrappedDek': validated_deks[owner_id],
        }

    def _create_session_unlocked(
        self,
        conn,
        user_id: str,
        role: str,
        device_id: str,
        device_name: str,
        token_family: Optional[str] = None,
    ) -> tuple[str, str, str, int]:
        session_id = str(uuid.uuid4())
        family = token_family or str(uuid.uuid4())
        raw_refresh = secrets.token_urlsafe(32)
        now_dt = datetime.now(timezone.utc)
        now_iso = now_dt.isoformat(timespec='seconds')
        expires_at = _iso_after(REFRESH_TOKEN_TTL_SECONDS, now_dt)
        conn.execute(
            """
            INSERT INTO sessions(
                id, user_id, device_id, device_name, refresh_hash, token_family,
                created_at, last_seen_at, expires_at, revoked_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
            """,
            (
                session_id,
                user_id,
                device_id,
                device_name,
                sha256_hex(raw_refresh),
                family,
                now_iso,
                now_iso,
                expires_at,
            ),
        )
        access_token, expires_in = self.issue_access_token(
            user_id=user_id,
            session_id=session_id,
            device_id=device_id,
            role=role,
            now_ts=int(now_dt.timestamp()),
        )
        return session_id, access_token, raw_refresh, expires_in

    def register(
        self,
        *,
        invite_code: object,
        username: object,
        kdf_salt: object,
        kdf_iterations: object,
        auth_key: object,
        public_key: object,
        encrypted_private_key: object,
        encrypted_recovery_blob: object = None,
        wrapped_dek: object,
        vault_name: object = None,
        device_id: object,
        device_name: object,
    ) -> tuple[dict, str]:
        if not valid_non_empty_str(invite_code, 256):
            raise InviteError('invite code is required')
        norm_username = normalize_username(username)
        if norm_username is None:
            raise ValidationError('invalid username', code='invalid_username')
        if decode_b64_fixed(kdf_salt, 16) is None:
            raise ValidationError('invalid kdfSalt')
        if (
            not isinstance(kdf_iterations, int)
            or isinstance(kdf_iterations, bool)
            or not (MIN_KDF_ITERATIONS <= kdf_iterations <= MAX_KDF_ITERATIONS)
        ):
            raise ValidationError('invalid kdfIterations')
        auth_key_bytes = decode_b64_fixed(auth_key, 32)
        if auth_key_bytes is None:
            raise ValidationError('invalid authKey')
        if not valid_non_empty_str(public_key, 2048):
            raise ValidationError('invalid publicKey')
        if not valid_non_empty_str(encrypted_private_key, 16384):
            raise ValidationError('invalid encryptedPrivateKey')
        if encrypted_recovery_blob is not None and not valid_non_empty_str(encrypted_recovery_blob, 32768):
            raise ValidationError('invalid encryptedRecoveryBlob')
        if not valid_non_empty_str(wrapped_dek, 4096):
            raise ValidationError('invalid wrappedDek')
        if not valid_device_id(device_id) or not valid_device_name(device_name):
            raise ValidationError('invalid device metadata')

        clean_vault_name = 'Personale'
        if vault_name is not None:
            if not isinstance(vault_name, str) or not (1 <= len(vault_name.strip()) <= 80):
                raise ValidationError('invalid vaultName')
            clean_vault_name = vault_name.strip()

        verifier = hash_auth_key(auth_key_bytes)
        code_hash = sha256_hex(str(invite_code).strip())
        now_iso = utc_now_iso()
        user_id = str(uuid.uuid4())
        personal_vault_id = str(uuid.uuid4())

        with self.db.transaction() as conn:
            invite = conn.execute(
                'SELECT id, role, expires_at, used_at, revoked_at FROM invites WHERE code_hash = ?',
                (code_hash,),
            ).fetchone()
            if (
                invite is None
                or invite['revoked_at'] is not None
                or invite['used_at'] is not None
                or _is_expired(invite['expires_at'])
            ):
                raise InviteError()

            existing_user = conn.execute('SELECT 1 FROM users WHERE username = ?', (norm_username,)).fetchone()
            if existing_user is not None:
                raise ConflictError('username already exists', code='username_taken')

            role = invite['role']
            conn.execute(
                """
                INSERT INTO users(
                    id, username, role, kdf_salt, kdf_iterations, auth_verifier,
                    public_key, encrypted_private_key, encrypted_recovery_blob, created_at, disabled_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
                """,
                (
                    user_id,
                    norm_username,
                    role,
                    str(kdf_salt).strip(),
                    kdf_iterations,
                    verifier,
                    public_key,
                    encrypted_private_key,
                    encrypted_recovery_blob,
                    now_iso,
                ),
            )
            cur = conn.execute(
                """
                UPDATE invites
                SET used_by = ?, used_at = ?
                WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL
                """,
                (user_id, now_iso, invite['id']),
            )
            if cur.rowcount != 1:
                raise InviteError()

            conn.execute(
                """
                INSERT INTO vaults(id, kind, name, key_version, created_by, created_at)
                VALUES (?, 'personal', ?, 1, ?, ?)
                """,
                (personal_vault_id, clean_vault_name, user_id, now_iso),
            )
            conn.execute(
                """
                INSERT INTO vault_members(vault_id, user_id, role, wrapped_dek, key_version, added_at)
                VALUES (?, ?, 'owner', ?, 1, ?)
                """,
                (personal_vault_id, user_id, wrapped_dek, now_iso),
            )
            session_id, access_token, raw_refresh, expires_in = self._create_session_unlocked(
                conn,
                user_id=user_id,
                role=role,
                device_id=device_id,
                device_name=str(device_name).strip(),
            )
            vaults = self._list_vaults_unlocked(conn, user_id)

        body = {
            'accessToken': access_token,
            'expiresIn': expires_in,
            'sessionId': session_id,
            'user': {
                'id': user_id,
                'username': norm_username,
                'role': role,
                'kdfSalt': str(kdf_salt).strip(),
                'kdfIterations': kdf_iterations,
                'publicKey': public_key,
                'encryptedPrivateKey': encrypted_private_key,
            },
            'vaults': vaults,
        }
        return body, raw_refresh

    def login(
        self,
        *,
        username: object,
        auth_key: object,
        device_id: object,
        device_name: object,
    ) -> tuple[dict, str]:
        norm_username = normalize_username(username)
        auth_key_bytes = decode_b64_fixed(auth_key, 32)
        if norm_username is None or auth_key_bytes is None:
            raise InvalidCredentialsError()
        if not valid_device_id(device_id) or not valid_device_name(device_name):
            raise ValidationError('invalid device metadata')

        row = self.db.connection().execute(
            """
            SELECT id, username, role, kdf_salt, kdf_iterations, auth_verifier,
                   public_key, encrypted_private_key, disabled_at
            FROM users
            WHERE username = ?
            """,
            (norm_username,),
        ).fetchone()
        if row is None or row['disabled_at'] is not None:
            _dummy_scrypt(auth_key_bytes)
            raise InvalidCredentialsError()

        if not verify_auth_key(auth_key_bytes, row['auth_verifier']):
            raise InvalidCredentialsError()

        with self.db.transaction() as conn:
            session_id, access_token, raw_refresh, expires_in = self._create_session_unlocked(
                conn,
                user_id=row['id'],
                role=row['role'],
                device_id=device_id,
                device_name=str(device_name).strip(),
            )
            vaults = self._list_vaults_unlocked(conn, row['id'])

        body = {
            'accessToken': access_token,
            'expiresIn': expires_in,
            'sessionId': session_id,
            'user': {
                'id': row['id'],
                'username': row['username'],
                'role': row['role'],
                'kdfSalt': row['kdf_salt'],
                'kdfIterations': int(row['kdf_iterations']),
                'publicKey': row['public_key'],
                'encryptedPrivateKey': row['encrypted_private_key'],
            },
            'vaults': vaults,
        }
        return body, raw_refresh

    def _revoke_family_unlocked(self, conn, token_family: str, now_iso: str) -> list[str]:
        rows = conn.execute(
            'SELECT id FROM sessions WHERE token_family = ? AND revoked_at IS NULL',
            (token_family,),
        ).fetchall()
        if not rows:
            return []
        ids = [row['id'] for row in rows]
        conn.execute(
            'UPDATE sessions SET revoked_at = ? WHERE token_family = ? AND revoked_at IS NULL',
            (now_iso, token_family),
        )
        return ids

    def refresh_session(self, raw_refresh_token: Optional[str]) -> tuple[dict, str]:
        if not raw_refresh_token:
            raise InvalidCredentialsError()
        token_hash = sha256_hex(raw_refresh_token)
        now_iso = utc_now_iso()
        revoked_to_cache: list[str] = []
        auth_failure: Optional[AuthError] = None
        body: Optional[dict] = None
        new_raw_refresh = ''

        try:
            with self.db.transaction() as conn:
                row = conn.execute(
                    """
                    SELECT s.id, s.user_id, s.device_id, s.device_name, s.token_family,
                           s.expires_at, s.revoked_at,
                           u.username, u.role, u.kdf_salt, u.kdf_iterations,
                           u.public_key, u.encrypted_private_key, u.disabled_at
                    FROM sessions s
                    JOIN users u ON u.id = s.user_id
                    WHERE s.refresh_hash = ?
                    """,
                    (token_hash,),
                ).fetchone()
                if row is None:
                    auth_failure = InvalidCredentialsError()
                elif row['revoked_at'] is not None:
                    revoked_to_cache.extend(self._revoke_family_unlocked(conn, row['token_family'], now_iso))
                    auth_failure = RefreshReuseError()
                elif row['disabled_at'] is not None or _is_expired(row['expires_at']):
                    conn.execute('UPDATE sessions SET revoked_at = ? WHERE id = ?', (now_iso, row['id']))
                    revoked_to_cache.append(row['id'])
                    auth_failure = InvalidCredentialsError()
                else:
                    conn.execute(
                        'UPDATE sessions SET revoked_at = ?, last_seen_at = ? WHERE id = ?',
                        (now_iso, now_iso, row['id']),
                    )
                    revoked_to_cache.append(row['id'])

                    new_session_id, access_token, new_raw_refresh, expires_in = self._create_session_unlocked(
                        conn,
                        user_id=row['user_id'],
                        role=row['role'],
                        device_id=row['device_id'],
                        device_name=row['device_name'],
                        token_family=row['token_family'],
                    )
                    vaults = self._list_vaults_unlocked(conn, row['user_id'])
                    body = {
                        'accessToken': access_token,
                        'expiresIn': expires_in,
                        'sessionId': new_session_id,
                        'user': {
                            'id': row['user_id'],
                            'username': row['username'],
                            'role': row['role'],
                            'kdfSalt': row['kdf_salt'],
                            'kdfIterations': int(row['kdf_iterations']),
                            'publicKey': row['public_key'],
                            'encryptedPrivateKey': row['encrypted_private_key'],
                        },
                        'vaults': vaults,
                    }
        finally:
            self._cache_revoked(revoked_to_cache)

        if auth_failure is not None:
            raise auth_failure
        assert body is not None
        return body, new_raw_refresh

    def logout_by_session(self, session_id: str, user_id: str) -> None:
        now_iso = utc_now_iso()
        revoked_ids: list[str] = []
        with self.db.transaction() as conn:
            row = conn.execute(
                'SELECT token_family FROM sessions WHERE id = ? AND user_id = ?',
                (session_id, user_id),
            ).fetchone()
            if row is not None:
                revoked_ids = self._revoke_family_unlocked(conn, row['token_family'], now_iso)
        self._cache_revoked(revoked_ids)

    def logout_by_refresh_token(self, raw_refresh_token: Optional[str]) -> None:
        if not raw_refresh_token:
            return
        now_iso = utc_now_iso()
        revoked_ids: list[str] = []
        with self.db.transaction() as conn:
            row = conn.execute(
                'SELECT token_family FROM sessions WHERE refresh_hash = ?',
                (sha256_hex(raw_refresh_token),),
            ).fetchone()
            if row is not None:
                revoked_ids = self._revoke_family_unlocked(conn, row['token_family'], now_iso)
        self._cache_revoked(revoked_ids)

    def list_sessions(self, user_id: str, current_session_id: str) -> list[dict]:
        rows = self.db.connection().execute(
            """
            SELECT id, device_id, device_name, created_at, last_seen_at, expires_at
            FROM sessions
            WHERE user_id = ? AND revoked_at IS NULL
            ORDER BY last_seen_at DESC, created_at DESC
            """,
            (user_id,),
        ).fetchall()
        now = datetime.now(timezone.utc)
        out: list[dict] = []
        for row in rows:
            if _is_expired(row['expires_at'], now):
                continue
            out.append(
                {
                    'id': row['id'],
                    'deviceId': row['device_id'],
                    'deviceName': row['device_name'],
                    'createdAt': row['created_at'],
                    'lastSeenAt': row['last_seen_at'],
                    'expiresAt': row['expires_at'],
                    'current': row['id'] == current_session_id,
                }
            )
        return out

    def revoke_session(self, user_id: str, session_id: str) -> None:
        now_iso = utc_now_iso()
        revoked_ids: list[str] = []
        with self.db.transaction() as conn:
            row = conn.execute(
                'SELECT id, device_id, token_family FROM sessions WHERE id = ? AND user_id = ?',
                (session_id, user_id),
            ).fetchone()
            if row is None:
                raise NotFoundError('session not found')
            revoked_ids = self._revoke_family_unlocked(conn, row['token_family'], now_iso)
            conn.execute(
                'DELETE FROM push_devices WHERE user_id = ? AND device_id = ?',
                (user_id, row['device_id']),
            )
        self._cache_revoked(revoked_ids)

    def _validate_vault_deks(self, conn, user_id: str, vault_deks: object) -> dict[str, str]:
        member_rows = conn.execute(
            'SELECT vault_id FROM vault_members WHERE user_id = ?',
            (user_id,),
        ).fetchall()
        expected_vaults = {row['vault_id'] for row in member_rows}
        if not isinstance(vault_deks, dict):
            raise ValidationError('vaultDeks must be an object')
        cleaned: dict[str, str] = {}
        for k, v in vault_deks.items():
            if not isinstance(k, str) or not valid_non_empty_str(v, 4096):
                raise ValidationError('invalid vaultDeks entry')
            cleaned[k] = v
        if set(cleaned.keys()) != expected_vaults:
            raise ValidationError('vaultDeks must match user vault memberships')
        return cleaned

    def change_password(
        self,
        *,
        user_id: str,
        current_session_id: str,
        current_device_id: str,
        current_auth_key: object,
        new_auth_key: object,
        new_kdf_salt: object,
        new_kdf_iterations: object,
        encrypted_private_key: object,
        vault_deks: object,
        encrypted_recovery_blob: object = None,
        revoke_other_sessions: bool = False,
    ) -> None:
        curr_key_bytes = decode_b64_fixed(current_auth_key, 32)
        next_key_bytes = decode_b64_fixed(new_auth_key, 32)
        if curr_key_bytes is None or next_key_bytes is None:
            raise ValidationError('invalid authKey')
        if decode_b64_fixed(new_kdf_salt, 16) is None:
            raise ValidationError('invalid kdfSalt')
        if (
            not isinstance(new_kdf_iterations, int)
            or isinstance(new_kdf_iterations, bool)
            or not (MIN_KDF_ITERATIONS <= new_kdf_iterations <= MAX_KDF_ITERATIONS)
        ):
            raise ValidationError('invalid kdfIterations')
        if not valid_non_empty_str(encrypted_private_key, 16384):
            raise ValidationError('invalid encryptedPrivateKey')
        if encrypted_recovery_blob is not None and not valid_non_empty_str(encrypted_recovery_blob, 32768):
            raise ValidationError('invalid encryptedRecoveryBlob')

        user = self.db.connection().execute(
            'SELECT auth_verifier, disabled_at FROM users WHERE id = ?',
            (user_id,),
        ).fetchone()
        if user is None or user['disabled_at'] is not None:
            raise InvalidCredentialsError()
        if not verify_auth_key(curr_key_bytes, user['auth_verifier']):
            raise InvalidCredentialsError()

        new_verifier = hash_auth_key(next_key_bytes)
        now_iso = utc_now_iso()
        revoked_ids: list[str] = []

        with self.db.transaction() as conn:
            validated_deks = self._validate_vault_deks(conn, user_id, vault_deks)
            if encrypted_recovery_blob is not None:
                conn.execute(
                    """
                    UPDATE users
                    SET kdf_salt = ?, kdf_iterations = ?, auth_verifier = ?,
                        encrypted_private_key = ?, encrypted_recovery_blob = ?
                    WHERE id = ?
                    """,
                    (
                        str(new_kdf_salt).strip(),
                        new_kdf_iterations,
                        new_verifier,
                        encrypted_private_key,
                        encrypted_recovery_blob,
                        user_id,
                    ),
                )
            else:
                conn.execute(
                    """
                    UPDATE users
                    SET kdf_salt = ?, kdf_iterations = ?, auth_verifier = ?,
                        encrypted_private_key = ?
                    WHERE id = ?
                    """,
                    (
                        str(new_kdf_salt).strip(),
                        new_kdf_iterations,
                        new_verifier,
                        encrypted_private_key,
                        user_id,
                    ),
                )
            for vid, w_dek in validated_deks.items():
                conn.execute(
                    'UPDATE vault_members SET wrapped_dek = ? WHERE vault_id = ? AND user_id = ?',
                    (w_dek, vid, user_id),
                )
            if revoke_other_sessions:
                other_rows = conn.execute(
                    'SELECT id FROM sessions WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
                    (user_id, current_session_id),
                ).fetchall()
                revoked_ids = [r['id'] for r in other_rows]
                if revoked_ids:
                    conn.execute(
                        'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
                        (now_iso, user_id, current_session_id),
                    )
                conn.execute(
                    'DELETE FROM push_devices WHERE user_id = ? AND device_id != ?',
                    (user_id, current_device_id),
                )

        self._cache_revoked(revoked_ids)

    def _find_valid_reset_unlocked(self, conn, norm_username: str, raw_token: str):
        row = conn.execute(
            """
            SELECT pr.id AS reset_id, pr.expires_at, pr.used_at,
                   u.id AS user_id, u.username, u.role, u.public_key,
                   u.encrypted_recovery_blob, u.disabled_at
            FROM password_resets pr
            JOIN users u ON u.id = pr.user_id
            WHERE u.username = ? AND pr.token_hash = ?
            """,
            (norm_username, sha256_hex(raw_token)),
        ).fetchone()
        if (
            row is None
            or row['disabled_at'] is not None
            or row['used_at'] is not None
            or _is_expired(row['expires_at'])
        ):
            raise ResetTokenError()
        return row

    def get_recovery_blob(self, username: object, reset_token: object) -> dict:
        norm_username = normalize_username(username)
        if norm_username is None or not valid_non_empty_str(reset_token, 512):
            raise ResetTokenError()
        conn = self.db.connection()
        row = self._find_valid_reset_unlocked(conn, norm_username, str(reset_token).strip())
        if not row['encrypted_recovery_blob']:
            raise NotFoundError('recovery blob not configured', code='recovery_unavailable')
        vault_rows = conn.execute(
            """
            SELECT v.id, v.kind, v.name, v.key_version, vm.wrapped_dek
            FROM vault_members vm
            JOIN vaults v ON v.id = vm.vault_id
            WHERE vm.user_id = ?
            ORDER BY CASE WHEN v.kind = 'personal' THEN 0 ELSE 1 END, v.created_at ASC
            """,
            (row['user_id'],),
        ).fetchall()
        return {
            'encryptedRecoveryBlob': row['encrypted_recovery_blob'],
            'vaults': [
                {
                    'id': vr['id'],
                    'kind': vr['kind'],
                    'name': vr['name'],
                    'keyVersion': int(vr['key_version']),
                    'wrappedDek': vr['wrapped_dek'],
                }
                for vr in vault_rows
            ],
        }

    def recover_account(
        self,
        *,
        username: object,
        reset_token: object,
        new_auth_key: object,
        new_kdf_salt: object,
        new_kdf_iterations: object,
        encrypted_private_key: object,
        vault_deks: object,
        encrypted_recovery_blob: object = None,
        device_id: object,
        device_name: object,
    ) -> tuple[dict, str]:
        norm_username = normalize_username(username)
        if norm_username is None or not valid_non_empty_str(reset_token, 512):
            raise ResetTokenError()
        next_key_bytes = decode_b64_fixed(new_auth_key, 32)
        if next_key_bytes is None:
            raise ValidationError('invalid authKey')
        if decode_b64_fixed(new_kdf_salt, 16) is None:
            raise ValidationError('invalid kdfSalt')
        if (
            not isinstance(new_kdf_iterations, int)
            or isinstance(new_kdf_iterations, bool)
            or not (MIN_KDF_ITERATIONS <= new_kdf_iterations <= MAX_KDF_ITERATIONS)
        ):
            raise ValidationError('invalid kdfIterations')
        if not valid_non_empty_str(encrypted_private_key, 16384):
            raise ValidationError('invalid encryptedPrivateKey')
        if encrypted_recovery_blob is not None and not valid_non_empty_str(encrypted_recovery_blob, 32768):
            raise ValidationError('invalid encryptedRecoveryBlob')
        if not valid_device_id(device_id) or not valid_device_name(device_name):
            raise ValidationError('invalid device metadata')

        new_verifier = hash_auth_key(next_key_bytes)
        now_iso = utc_now_iso()
        revoked_ids: list[str] = []

        with self.db.transaction() as conn:
            row = self._find_valid_reset_unlocked(conn, norm_username, str(reset_token).strip())
            user_id = row['user_id']
            validated_deks = self._validate_vault_deks(conn, user_id, vault_deks)

            cur = conn.execute(
                'UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL',
                (now_iso, row['reset_id']),
            )
            if cur.rowcount != 1:
                raise ResetTokenError()

            if encrypted_recovery_blob is not None:
                conn.execute(
                    """
                    UPDATE users
                    SET kdf_salt = ?, kdf_iterations = ?, auth_verifier = ?,
                        encrypted_private_key = ?, encrypted_recovery_blob = ?
                    WHERE id = ?
                    """,
                    (
                        str(new_kdf_salt).strip(),
                        new_kdf_iterations,
                        new_verifier,
                        encrypted_private_key,
                        encrypted_recovery_blob,
                        user_id,
                    ),
                )
            else:
                conn.execute(
                    """
                    UPDATE users
                    SET kdf_salt = ?, kdf_iterations = ?, auth_verifier = ?,
                        encrypted_private_key = ?
                    WHERE id = ?
                    """,
                    (
                        str(new_kdf_salt).strip(),
                        new_kdf_iterations,
                        new_verifier,
                        encrypted_private_key,
                        user_id,
                    ),
                )
            for vid, w_dek in validated_deks.items():
                conn.execute(
                    'UPDATE vault_members SET wrapped_dek = ? WHERE vault_id = ? AND user_id = ?',
                    (w_dek, vid, user_id),
                )

            old_rows = conn.execute(
                'SELECT id FROM sessions WHERE user_id = ? AND revoked_at IS NULL',
                (user_id,),
            ).fetchall()
            revoked_ids = [r['id'] for r in old_rows]
            if revoked_ids:
                conn.execute(
                    'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL',
                    (now_iso, user_id),
                )
            conn.execute('DELETE FROM push_devices WHERE user_id = ?', (user_id,))

            session_id, access_token, raw_refresh, expires_in = self._create_session_unlocked(
                conn,
                user_id=user_id,
                role=row['role'],
                device_id=device_id,
                device_name=str(device_name).strip(),
            )
            vaults = self._list_vaults_unlocked(conn, user_id)

        self._cache_revoked(revoked_ids)

        body = {
            'accessToken': access_token,
            'expiresIn': expires_in,
            'sessionId': session_id,
            'user': {
                'id': row['user_id'],
                'username': row['username'],
                'role': row['role'],
                'kdfSalt': str(new_kdf_salt).strip(),
                'kdfIterations': new_kdf_iterations,
                'publicKey': row['public_key'],
                'encryptedPrivateKey': encrypted_private_key,
            },
            'vaults': vaults,
        }
        return body, raw_refresh
