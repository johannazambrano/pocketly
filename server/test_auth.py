"""Test completi per motore auth, sessioni HttpOnly, CSRF, API v2, rate limiter e CLI (PKT-25.5)."""
import base64
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import auth as auth_mod  # noqa: E402
import cli as cli_mod  # noqa: E402
import main  # noqa: E402
import webpush  # noqa: E402

LEGACY_KEY = 'k' * 40
TOKEN_SECRET = 's' * 48
PAYLOAD_V1 = {
    'format': 'pocketly-encrypted-backup',
    'version': 1,
    'kdf': 'PBKDF2-SHA256',
    'iterations': 600000,
    'salt': 'c2FsdA==',
    'iv': 'aXY=',
    'data': 'ZGF0YQ==',
}
PAYLOAD_V2_GZIP = {
    'format': 'pocketly-encrypted-backup',
    'version': 2,
    'compression': 'gzip',
    'keyVersion': 1,
    'iv': base64.b64encode(os.urandom(12)).decode('ascii'),
    'data': base64.b64encode(os.urandom(64)).decode('ascii'),
}


def b64_bytes(n: int) -> str:
    return base64.b64encode(os.urandom(n)).decode('ascii')


def extract_cookie_pair(set_cookie_headers: list[str]) -> str:
    for header in set_cookie_headers:
        first = header.split(';', 1)[0].strip()
        if first.startswith(f'{auth_mod.REFRESH_COOKIE_NAME}='):
            return first
    return ''


def make_push_payload() -> str:
    ephemeral = webpush.generate_vapid_keys()
    as_pub = webpush.b64url_decode(ephemeral['publicKey'])
    return webpush.b64url_encode(
        os.urandom(16) + (4096).to_bytes(4, 'big') + (65).to_bytes(1, 'big') + as_pub + os.urandom(32)
    )


class AuthApiV2Test(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)
        self.push_calls: list[tuple[str, str]] = []

        def fake_sender(endpoint: str, payload_b64: str, vapid: dict, ttl: int = 86400) -> int:
            self.push_calls.append((endpoint, payload_b64))
            return 201

        self.server = main.make_server(
            '127.0.0.1',
            0,
            self.data_dir,
            LEGACY_KEY,
            sender=fake_sender,
            start_dispatcher=False,
            token_secret=TOKEN_SECRET,
            secure_cookies=True,
        )
        self.port = self.server.server_address[1]
        self.host_header = f'127.0.0.1:{self.port}'
        self.origin = f'http://{self.host_header}'
        self.url = self.origin
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def request(self, method: str, path: str, body=None, headers: dict | None = None):
        data = None if body is None else json.dumps(body).encode('utf-8')
        req = urllib.request.Request(self.url + path, data=data, method=method)
        if data is not None:
            req.add_header('Content-Type', 'application/json')
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        try:
            with urllib.request.urlopen(req) as res:
                raw = res.read()
                return res.status, json.loads(raw) if raw else None, res.headers
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            return exc.code, json.loads(raw) if raw else None, exc.headers

    def register_user(self, username: str, role: str = 'admin', device_id: str = 'dev-primary-01'):
        out = io.StringIO()
        argv = ['--data-dir', str(self.data_dir), '--create-invite', '--json']
        if role == 'admin':
            argv.append('--admin')
        rc = cli_mod.run_cli(argv, out=out)
        self.assertEqual(rc, 0)
        invite = json.loads(out.getvalue())

        auth_key = b64_bytes(32)
        kdf_salt = b64_bytes(16)
        status, body, headers = self.request(
            'POST',
            '/api/auth/register',
            {
                'inviteCode': invite['code'],
                'username': username,
                'kdfSalt': kdf_salt,
                'kdfIterations': 600000,
                'authKey': auth_key,
                'publicKey': b64_bytes(65),
                'encryptedPrivateKey': b64_bytes(96),
                'encryptedRecoveryBlob': b64_bytes(128),
                'wrappedDek': b64_bytes(64),
                'vaultName': f'Vault {username}',
                'deviceId': device_id,
                'deviceName': 'Test Browser',
            },
        )
        self.assertEqual(status, 201, body)
        set_cookies = headers.get_all('Set-Cookie') or []
        cookie = extract_cookie_pair(set_cookies)
        return {
            'inviteCode': invite['code'],
            'authKey': auth_key,
            'kdfSalt': kdf_salt,
            'body': body,
            'cookie': cookie,
            'setCookies': set_cookies,
            'accessToken': body['accessToken'],
            'sessionId': body['sessionId'],
            'vaultId': body['vaults'][0]['id'],
        }

    def test_dual_mode_legacy_poi_410_e_anti_enumerazione_kdf(self):
        # 1. Prima di registrare utenti: authMode=legacy e sync legacy attivo
        st, health, _ = self.request('GET', '/api/health')
        self.assertEqual((st, health), (200, {'service': 'pocketly-sync', 'api': 2, 'authMode': 'legacy'}))
        st_legacy, _, _ = self.request('GET', '/api/sync', headers={'Authorization': f'Bearer {LEGACY_KEY}'})
        self.assertEqual(st_legacy, 200)

        # 2. KDF params anti-enumerazione per utente inesistente: salt sintetico deterministico
        st1, p1, _ = self.request('POST', '/api/auth/params', {'username': 'Fantasma'})
        st2, p2, _ = self.request('POST', '/api/auth/params', {'username': ' fantasma '})
        self.assertEqual(st1, 200)
        self.assertEqual(st2, 200)
        self.assertEqual(p1, p2)
        self.assertEqual(p1['iterations'], 600000)
        self.assertEqual(len(base64.b64decode(p1['salt'])), 16)

        # 3. Registra admin -> authMode=accounts e tutti gli endpoint legacy diventano 410 Gone
        reg = self.register_user('Mario.Rossi', role='admin')
        self.assertEqual(reg['body']['user']['username'], 'mario.rossi')
        cookie_hdr = reg['setCookies'][0]
        self.assertIn('HttpOnly', cookie_hdr)
        self.assertIn('SameSite=Strict', cookie_hdr)
        self.assertIn('Path=/api/auth', cookie_hdr)
        self.assertIn('Secure', cookie_hdr)

        st_h2, health2, _ = self.request('GET', '/api/health')
        self.assertEqual(health2['authMode'], 'accounts')

        for method, path, body in (
            ('GET', '/api/sync', None),
            ('PUT', '/api/sync', {'baseVersion': 0, 'payload': PAYLOAD_V1}),
            ('GET', '/api/push/config', None),
            ('PUT', '/api/push/subscription', {'deviceId': 'dev-12345678'}),
            ('PUT', '/api/push/schedule', {'items': []}),
            ('POST', '/api/push/test', {'deviceId': 'dev-12345678'}),
            ('DELETE', '/api/push/subscription', {'deviceId': 'dev-12345678'}),
        ):
            st_gone, body_gone, _ = self.request(
                method,
                path,
                body,
                headers={'Authorization': f'Bearer {LEGACY_KEY}'},
            )
            self.assertEqual(st_gone, 410, (method, path, body_gone))

        # 4. KDF params per utente registrato restituisce il suo salt reale (diverso dal sintetico)
        st_real, p_real, _ = self.request('POST', '/api/auth/params', {'username': 'MARIO.ROSSI'})
        self.assertEqual(st_real, 200)
        self.assertEqual(p_real['salt'], reg['kdfSalt'])

        # 5. Invito monouso: il secondo tentativo fallisce
        st_reuse, _, _ = self.request(
            'POST',
            '/api/auth/register',
            {
                'inviteCode': reg['inviteCode'],
                'username': 'altro',
                'kdfSalt': b64_bytes(16),
                'kdfIterations': 600000,
                'authKey': b64_bytes(32),
                'publicKey': b64_bytes(65),
                'encryptedPrivateKey': b64_bytes(96),
                'wrappedDek': b64_bytes(64),
                'deviceId': 'dev-other-01',
                'deviceName': 'Other',
            },
        )
        self.assertEqual(st_reuse, 400)

    def test_refresh_rotation_reuse_family_revocation_e_csrf_senza_referer(self):
        reg = self.register_user('anna', role='admin')
        cookie1 = reg['cookie']

        # CSRF checks su /api/auth/refresh (nessun fallback su Referer!)
        for bad_headers in (
            {'Cookie': cookie1, 'Origin': self.origin},  # manca X-Pocketly-Client
            {'Cookie': cookie1, 'X-Pocketly-Client': '1', 'Referer': f'{self.origin}/impostazioni'},  # manca Origin
            {'Cookie': cookie1, 'X-Pocketly-Client': '1', 'Origin': 'https://evil.example'},  # Origin diverso
        ):
            st_csrf, _, _ = self.request('POST', '/api/auth/refresh', headers=bad_headers)
            self.assertEqual(st_csrf, 403, bad_headers)

        # CSRF check anche su /api/auth/logout con cookie
        st_logout_csrf, _, _ = self.request(
            'POST',
            '/api/auth/logout',
            headers={'Cookie': cookie1, 'X-Pocketly-Client': '1', 'Referer': self.origin},
        )
        self.assertEqual(st_logout_csrf, 403)

        # Refresh valido con X-Pocketly-Client: 1 e Origin == Host
        st_ref, body_ref, hdr_ref = self.request(
            'POST',
            '/api/auth/refresh',
            headers={'Cookie': cookie1, 'X-Pocketly-Client': '1', 'Origin': self.origin},
        )
        self.assertEqual(st_ref, 200, body_ref)
        cookie2 = extract_cookie_pair(hdr_ref.get_all('Set-Cookie') or [])
        token2 = body_ref['accessToken']
        self.assertNotEqual(cookie2, cookie1)
        self.assertNotEqual(body_ref['sessionId'], reg['sessionId'])

        # Verifica che la nuova sessione funzioni
        st_sess, _, _ = self.request('GET', '/api/sessions', headers={'Authorization': f'Bearer {token2}'})
        self.assertEqual(st_sess, 200)

        # Reuse del vecchio refresh cookie -> revoca l'intera token_family!
        st_reuse, body_reuse, hdr_reuse = self.request(
            'POST',
            '/api/auth/refresh',
            headers={'Cookie': cookie1, 'X-Pocketly-Client': '1', 'Origin': self.origin},
        )
        self.assertEqual(st_reuse, 401)
        self.assertEqual(body_reuse['error'], 'token_reused')
        self.assertIn('Max-Age=0', (hdr_reuse.get_all('Set-Cookie') or [''])[0])

        # Anche token2 e cookie2 della stessa famiglia sono ora revocati
        st_after_t2, _, _ = self.request('GET', '/api/sessions', headers={'Authorization': f'Bearer {token2}'})
        self.assertEqual(st_after_t2, 401)
        st_after_c2, _, _ = self.request(
            'POST',
            '/api/auth/refresh',
            headers={'Cookie': cookie2, 'X-Pocketly-Client': '1', 'Origin': self.origin},
        )
        self.assertEqual(st_after_c2, 401)

    def test_revoca_immediata_sessione_pulisce_push_e_logout(self):
        reg = self.register_user('luca', role='admin', device_id='device-desktop-01')
        vault_id = reg['vaultId']

        # Secondo login dallo stesso account (telefono)
        st_login, login_body, login_hdrs = self.request(
            'POST',
            '/api/auth/login',
            {
                'username': 'luca',
                'authKey': reg['authKey'],
                'deviceId': 'device-phone-02',
                'deviceName': 'iPhone',
            },
        )
        self.assertEqual(st_login, 200)
        phone_token = login_body['accessToken']
        phone_session_id = login_body['sessionId']
        phone_cookie = extract_cookie_pair(login_hdrs.get_all('Set-Cookie') or [])

        # Registra sottoscrizione push e promemoria per device-phone-02
        keys = webpush.generate_vapid_keys()
        st_sub, _, _ = self.request(
            'PUT',
            f'/api/vaults/{vault_id}/push/subscription',
            {
                'deviceId': 'device-phone-02',
                'endpoint': 'https://web.push.apple.com/Q99',
                'p256dh': keys['publicKey'],
                'auth': webpush.b64url_encode(os.urandom(16)),
            },
            headers={'Authorization': f'Bearer {phone_token}'},
        )
        self.assertEqual(st_sub, 200)
        # Le preferenze del dispositivo tornano a chi compone le sue notifiche
        phone_sub = {
            'deviceId': 'device-phone-02',
            'endpoint': 'https://web.push.apple.com/Q99',
            'p256dh': keys['publicKey'],
            'auth': webpush.b64url_encode(os.urandom(16)),
            'discreet': True,
            'locale': 'en',
        }
        sub_url = f'/api/vaults/{vault_id}/push/subscription'
        phone_hdr = {'Authorization': f'Bearer {phone_token}'}
        self.assertEqual(self.request('PUT', sub_url, phone_sub, headers=phone_hdr)[0], 200)
        self.assertEqual(self.request('PUT', sub_url, {**phone_sub, 'discreet': 'si'}, headers=phone_hdr)[0], 400)
        _, prefs, _ = self.request('GET', f'/api/vaults/{vault_id}/push/config', headers=phone_hdr)
        stored = next(d for d in prefs['devices'] if d['deviceId'] == 'device-phone-02')
        self.assertEqual((stored['discreet'], stored['locale']), (True, 'en'))
        st_sch, _, _ = self.request(
            'PUT',
            f'/api/vaults/{vault_id}/push/schedule',
            {'items': [{'id': 'rem-1', 'deviceId': 'device-phone-02', 'fireAt': int(time.time()) + 300, 'payload': make_push_payload()}]},
            headers={'Authorization': f'Bearer {phone_token}'},
        )
        self.assertEqual(st_sch, 200)

        # Lista sessioni
        st_list, list_body, _ = self.request(
            'GET',
            '/api/sessions',
            headers={'Authorization': f'Bearer {reg["accessToken"]}'},
        )
        self.assertEqual(st_list, 200)
        self.assertEqual(len(list_body['sessions']), 2)

        # Revoca immediata sessione telefono -> Access Token telefono respinto subito e push rimossa
        st_del, _, _ = self.request(
            'DELETE',
            f'/api/sessions/{phone_session_id}',
            headers={'Authorization': f'Bearer {reg["accessToken"]}'},
        )
        self.assertEqual(st_del, 200)
        st_phone_after, _, _ = self.request('GET', '/api/vaults', headers={'Authorization': f'Bearer {phone_token}'})
        self.assertEqual(st_phone_after, 401)
        st_phone_ref, _, _ = self.request(
            'POST',
            '/api/auth/refresh',
            headers={'Cookie': phone_cookie, 'X-Pocketly-Client': '1', 'Origin': self.origin},
        )
        self.assertEqual(st_phone_ref, 401)

        _, cfg, _ = self.request(
            'GET',
            f'/api/vaults/{vault_id}/push/config',
            headers={'Authorization': f'Bearer {reg["accessToken"]}'},
        )
        self.assertEqual(cfg['devices'], [])

        # Logout esplicito con cookie + CSRF valida
        st_out, _, hdr_out = self.request(
            'POST',
            '/api/auth/logout',
            headers={'Cookie': reg['cookie'], 'X-Pocketly-Client': '1', 'Origin': self.origin},
        )
        self.assertEqual(st_out, 200)
        self.assertIn('Max-Age=0', (hdr_out.get_all('Set-Cookie') or [''])[0])
        st_after_logout, _, _ = self.request(
            'GET',
            '/api/sessions',
            headers={'Authorization': f'Bearer {reg["accessToken"]}'},
        )
        self.assertEqual(st_after_logout, 401)

    def test_isolamento_multi_vault_sync_v2_e_push_con_hardening_pkt14(self):
        admin_reg = self.register_user('admin', role='admin', device_id='dev-admin-01')

        # Admin crea invito membro per utente B
        st_inv, inv_b, _ = self.request(
            'POST',
            '/api/admin/invites',
            {'role': 'member', 'ttlHours': 12},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual(st_inv, 201)

        st_reg_b, body_b, _ = self.request(
            'POST',
            '/api/auth/register',
            {
                'inviteCode': inv_b['code'],
                'username': 'utente_b',
                'kdfSalt': b64_bytes(16),
                'kdfIterations': 600000,
                'authKey': b64_bytes(32),
                'publicKey': b64_bytes(65),
                'encryptedPrivateKey': b64_bytes(96),
                'wrappedDek': b64_bytes(64),
                'deviceId': 'dev-utenteb-01',
                'deviceName': 'Android B',
            },
        )
        self.assertEqual(st_reg_b, 201)
        token_b = body_b['accessToken']
        vault_b = body_b['vaults'][0]['id']
        vault_a = admin_reg['vaultId']

        # Member B non puo usare rotte /api/admin/*
        self.assertEqual(
            self.request('GET', '/api/admin/invites', headers={'Authorization': f'Bearer {token_b}'})[0],
            403,
        )

        # Member B non puo leggere/scrivere sync o push del vault A
        self.assertEqual(
            self.request('GET', f'/api/vaults/{vault_a}/sync', headers={'Authorization': f'Bearer {token_b}'})[0],
            403,
        )
        self.assertEqual(
            self.request(
                'PUT',
                f'/api/vaults/{vault_a}/sync',
                {'baseVersion': 0, 'payload': PAYLOAD_V2_GZIP},
                headers={'Authorization': f'Bearer {token_b}'},
            )[0],
            403,
        )
        self.assertEqual(
            self.request('GET', f'/api/vaults/{vault_a}/push/config', headers={'Authorization': f'Bearer {token_b}'})[0],
            403,
        )

        # Sync v2 (con gzip) sul vault A: 200, ETag, 304, 409 e rifiuto plaintext 400
        self.assertEqual(
            self.request(
                'PUT',
                f'/api/vaults/{vault_a}/sync',
                {'baseVersion': 0, 'payload': {'plaintext': True}},
                headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
            )[0],
            400,
        )
        st_put, put_body, _ = self.request(
            'PUT',
            f'/api/vaults/{vault_a}/sync',
            {'baseVersion': 0, 'payload': PAYLOAD_V2_GZIP},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual((st_put, put_body), (200, {'version': 1}))
        st_409, body_409, _ = self.request(
            'PUT',
            f'/api/vaults/{vault_a}/sync',
            {'baseVersion': 0, 'payload': PAYLOAD_V2_GZIP},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual((st_409, body_409), (409, {'version': 1}))
        st_304, _, _ = self.request(
            'GET',
            f'/api/vaults/{vault_a}/sync',
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}', 'If-None-Match': '"1"'},
        )
        self.assertEqual(st_304, 304)

        # Push config isolato per vault + PKT-14 valid_endpoint preservato
        keys_a = webpush.generate_vapid_keys()
        keys_b = webpush.generate_vapid_keys()
        auth_a = webpush.b64url_encode(os.urandom(16))
        auth_b = webpush.b64url_encode(os.urandom(16))

        # Endpoint locale rifiutato anche in API v2
        st_bad_ep, _, _ = self.request(
            'PUT',
            f'/api/vaults/{vault_a}/push/subscription',
            {'deviceId': 'dev-admin-01', 'endpoint': 'https://192.168.1.10/push', 'p256dh': keys_a['publicKey'], 'auth': auth_a},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual(st_bad_ep, 400)

        self.assertEqual(
            self.request(
                'PUT',
                f'/api/vaults/{vault_a}/push/subscription',
                {'deviceId': 'dev-admin-01', 'endpoint': 'https://fcm.googleapis.com/a', 'p256dh': keys_a['publicKey'], 'auth': auth_a},
                headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
            )[0],
            200,
        )
        self.assertEqual(
            self.request(
                'PUT',
                f'/api/vaults/{vault_b}/push/subscription',
                {'deviceId': 'dev-utenteb-01', 'endpoint': 'https://fcm.googleapis.com/b', 'p256dh': keys_b['publicKey'], 'auth': auth_b},
                headers={'Authorization': f'Bearer {token_b}'},
            )[0],
            200,
        )

        _, cfg_a, _ = self.request(
            'GET',
            f'/api/vaults/{vault_a}/push/config',
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        _, cfg_b, _ = self.request(
            'GET',
            f'/api/vaults/{vault_b}/push/config',
            headers={'Authorization': f'Bearer {token_b}'},
        )
        self.assertEqual([d['deviceId'] for d in cfg_a['devices']], ['dev-admin-01'])
        self.assertEqual([d['deviceId'] for d in cfg_b['devices']], ['dev-utenteb-01'])

        # Push test su vault A chiama sender mockato con endpoint pubblico A
        st_test, test_body, _ = self.request(
            'POST',
            f'/api/vaults/{vault_a}/push/test',
            {'deviceId': 'dev-admin-01', 'payload': make_push_payload()},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual((st_test, test_body), (200, {'status': 201}))
        self.assertEqual(self.push_calls[0][0], 'https://fcm.googleapis.com/a')

    def test_change_password_recovery_key_e_cli(self):
        admin_reg = self.register_user('capo', role='admin', device_id='dev-capo-01')
        member_inv_out = io.StringIO()
        self.assertEqual(
            cli_mod.run_cli(['--data-dir', str(self.data_dir), '--create-invite', '--json'], out=member_inv_out),
            0,
        )
        member_inv = json.loads(member_inv_out.getvalue())

        # Lista e revoca via admin API su un invito extra
        st_ci, extra_inv, _ = self.request(
            'POST',
            '/api/admin/invites',
            {'role': 'member', 'ttlHours': 4},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual(st_ci, 201)
        self.assertEqual(
            self.request(
                'DELETE',
                f'/api/admin/invites/{extra_inv["id"]}',
                headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
            )[0],
            200,
        )

        # Registra membro con invito da CLI
        member_key1 = b64_bytes(32)
        st_m, body_m, _ = self.request(
            'POST',
            '/api/auth/register',
            {
                'inviteCode': member_inv['code'],
                'username': 'giulia',
                'kdfSalt': b64_bytes(16),
                'kdfIterations': 600000,
                'authKey': member_key1,
                'publicKey': b64_bytes(65),
                'encryptedPrivateKey': b64_bytes(96),
                'encryptedRecoveryBlob': 'recovery-blob-orig',
                'wrappedDek': b64_bytes(64),
                'deviceId': 'dev-giulia-01',
                'deviceName': 'PC Giulia',
            },
        )
        self.assertEqual(st_m, 201)
        m_token1 = body_m['accessToken']
        m_vault = body_m['vaults'][0]['id']

        # Secondo login di Giulia
        st_m2, body_m2, _ = self.request(
            'POST',
            '/api/auth/login',
            {'username': 'giulia', 'authKey': member_key1, 'deviceId': 'dev-giulia-02', 'deviceName': 'Phone Giulia'},
        )
        self.assertEqual(st_m2, 200)
        m_token2 = body_m2['accessToken']

        # Change password con revoca altre sessioni
        member_key2 = b64_bytes(32)
        st_cp, _, _ = self.request(
            'POST',
            '/api/auth/change-password',
            {
                'currentAuthKey': member_key1,
                'newAuthKey': member_key2,
                'newKdfSalt': b64_bytes(16),
                'newKdfIterations': 650000,
                'encryptedPrivateKey': b64_bytes(96),
                'vaultDeks': {m_vault: 'wrapped-dek-v2'},
                'revokeOtherSessions': True,
            },
            headers={'Authorization': f'Bearer {m_token1}'},
        )
        self.assertEqual(st_cp, 200)
        self.assertEqual(self.request('GET', '/api/vaults', headers={'Authorization': f'Bearer {m_token2}'})[0], 401)
        self.assertEqual(
            self.request(
                'POST',
                '/api/auth/login',
                {'username': 'giulia', 'authKey': member_key1, 'deviceId': 'dev-giulia-03', 'deviceName': 'Old'},
            )[0],
            401,
        )

        # Admin emette token reset monouso
        st_rst, rst_body, _ = self.request(
            'POST',
            '/api/admin/password-resets',
            {'username': 'giulia', 'ttlHours': 1},
            headers={'Authorization': f'Bearer {admin_reg["accessToken"]}'},
        )
        self.assertEqual(st_rst, 201)

        st_blob, blob_body, _ = self.request(
            'POST',
            '/api/auth/recover/blob',
            {'username': 'giulia', 'resetToken': rst_body['resetToken']},
        )
        self.assertEqual(st_blob, 200)
        self.assertEqual(blob_body['encryptedRecoveryBlob'], 'recovery-blob-orig')
        self.assertTrue(all(v['wrappedDek'] for v in blob_body['vaults']))

        member_key3 = b64_bytes(32)
        st_rec, rec_body, _ = self.request(
            'POST',
            '/api/auth/recover',
            {
                'username': 'giulia',
                'resetToken': rst_body['resetToken'],
                'newAuthKey': member_key3,
                'newKdfSalt': b64_bytes(16),
                'newKdfIterations': 600000,
                'encryptedPrivateKey': b64_bytes(96),
                'vaultDeks': {m_vault: 'wrapped-dek-v3'},
                'encryptedRecoveryBlob': 'recovery-blob-new',
                'deviceId': 'dev-giulia-04',
                'deviceName': 'Recovered Device',
            },
        )
        self.assertEqual(st_rec, 200)
        self.assertEqual(rec_body['vaults'][0]['wrappedDek'], 'wrapped-dek-v3')
        # Vecchia sessione di Giulia revocata dal recover
        self.assertEqual(self.request('GET', '/api/vaults', headers={'Authorization': f'Bearer {m_token1}'})[0], 401)
        # Token reset monouso non riutilizzabile
        self.assertEqual(
            self.request(
                'POST',
                '/api/auth/recover/blob',
                {'username': 'giulia', 'resetToken': rst_body['resetToken']},
            )[0],
            400,
        )

    def test_rate_limit_doppio_asse_pruning_e_log_sanitizzati(self):
        self.register_user('bersaglio', role='admin')
        wrong_key = b64_bytes(32)

        # Chi conosce lo username non può chiuderne fuori il proprietario con pochi tentativi da altri indirizzi
        def login(ip, key):
            return self.request(
                'POST',
                '/api/auth/login',
                {'username': 'bersaglio', 'authKey': key, 'deviceId': 'dev-12345678', 'deviceName': 'PC'},
                headers={'X-Real-IP': ip},
            )[0]

        for i in range(main.MAX_FAILURES):
            self.assertEqual(login('203.0.113.10', wrong_key), 401, i)
        self.assertEqual(login('203.0.113.10', wrong_key), 429)
        self.assertEqual(login('203.0.113.99', wrong_key), 401)

        # Il solo username ha comunque un tetto, dieci volte più alto, contro i tentativi distribuiti
        by_user = auth_mod.DualRateLimiter(max_failures=10)
        for i in range(100):
            self.assertFalse(by_user.blocked('192.0.2.200', 'bersaglio'), i)
            by_user.add(f'192.0.2.{i}', 'bersaglio')
        self.assertTrue(by_user.blocked('192.0.2.200', 'bersaglio'))

        # Gli inviti errati in registrazione non pesano sullo username
        for i in range(2):
            self.request(
                'POST', '/api/auth/register', {'username': 'vittima'}, headers={'X-Real-IP': '203.0.113.55'}
            )
        self.assertNotIn('user:vittima', self.server.auth_failures._entries)

        # Pruning automatico oltre soglia
        limiter = auth_mod.DualRateLimiter(max_failures=10, window_seconds=15 * 60, prune_threshold=256)
        with limiter.lock:
            stale_ts = time.monotonic() - 3600
            for idx in range(300):
                limiter._entries[f'ip:198.51.100.{idx}'] = [stale_ts]
        limiter.add('198.51.100.1')
        self.assertLess(len(limiter._entries), 10)

        # X-Real-IP ignorato se peer non e loopback
        handler = object.__new__(
            main.make_handler(self.server.store, self.server.push_store, LEGACY_KEY, main.Failures(), self.server.auth_service)
        )
        handler.client_address = ('198.51.100.5', 43210)
        handler.headers = {'X-Real-IP': '10.0.0.1'}
        self.assertEqual(handler.client_ip(), '198.51.100.5')

        # Sanitizzazione log_message
        buf = io.StringIO()
        old_stderr = sys.stderr
        try:
            sys.stderr = buf
            handler.log_message('"%s" %s %s', 'GET /api/users/segreto/public-key?token=abc HTTP/1.1', '200', '-')
        finally:
            sys.stderr = old_stderr
        logged = buf.getvalue()
        self.assertNotIn('segreto', logged)
        self.assertNotIn('token=abc', logged)
        self.assertIn('/api/users/<redacted>/public-key', logged)

    def test_condivisione_vault_inviti_e_rotazione_chiave_forward_secrecy(self):
        alice = self.register_user('alice', role='admin', device_id='dev-alice-01')
        bob = self.register_user('bob', role='member', device_id='dev-bob-0001')
        carol = self.register_user('carol', role='member', device_id='dev-carol-01')
        dave = self.register_user('dave', role='member', device_id='dev-dave-001')

        alice_hdr = {'Authorization': f'Bearer {alice["accessToken"]}'}
        bob_hdr = {'Authorization': f'Bearer {bob["accessToken"]}'}
        carol_hdr = {'Authorization': f'Bearer {carol["accessToken"]}'}
        dave_hdr = {'Authorization': f'Bearer {dave["accessToken"]}'}

        # 1. Lookup public key
        self.assertEqual(self.request('GET', '/api/users/bob/public-key')[0], 401)
        st_pk, body_pk, _ = self.request('GET', '/api/users/BOB/public-key', headers=alice_hdr)
        self.assertEqual(st_pk, 200)
        self.assertEqual(body_pk['username'], 'bob')
        self.assertEqual(body_pk['publicKey'], bob['body']['user']['publicKey'])
        self.assertEqual(self.request('GET', '/api/users/nessuno/public-key', headers=alice_hdr)[0], 404)
        self.assertEqual(self.request('GET', '/api/users/x!/public-key', headers=alice_hdr)[0], 400)

        # 2. Crea vault condiviso e verifica che quello personale non sia condivisibile
        st_sv, body_sv, _ = self.request(
            'POST',
            '/api/vaults',
            {'name': 'Casa', 'kind': 'shared', 'wrappedDek': 'alice-shared-dek-v1'},
            headers=alice_hdr,
        )
        self.assertEqual(st_sv, 201)
        shared_id = body_sv['vault']['id']
        personal_id = alice['vaultId']

        # Id scelto dal client: solo UUID, mai un archivio già esistente
        chosen = {'id': '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f9', 'name': 'Scelto', 'wrappedDek': 'w'}
        st_id, body_id, _ = self.request('POST', '/api/vaults', chosen, headers=alice_hdr)
        self.assertEqual((st_id, body_id['vault']['id']), (201, chosen['id']))
        st_dup, body_dup, _ = self.request('POST', '/api/vaults', chosen, headers=bob_hdr)
        self.assertEqual((st_dup, body_dup['error']), (409, 'vault_exists'))
        self.assertEqual(self.request('POST', '/api/vaults', {**chosen, 'id': '../x'}, headers=alice_hdr)[0], 400)

        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{personal_id}/invites',
                {'username': 'bob', 'ephemeralPub': b64_bytes(91), 'wrappedDek': 'w', 'keyVersion': 1},
                headers=alice_hdr,
            )[0],
            400,
        )

        # Self-invite e keyVersion errata rifiutati
        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{shared_id}/invites',
                {'username': 'alice', 'ephemeralPub': b64_bytes(91), 'wrappedDek': 'w', 'keyVersion': 1},
                headers=alice_hdr,
            )[0],
            400,
        )
        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{shared_id}/invites',
                {'username': 'bob', 'ephemeralPub': b64_bytes(91), 'wrappedDek': 'w', 'keyVersion': 9},
                headers=alice_hdr,
            )[0],
            409,
        )

        # 3. Inviti a Bob, Carol e Dave (con duplicato bloccato 409)
        eph_bob = b64_bytes(91)
        st_i_bob, inv_bob, _ = self.request(
            'POST',
            f'/api/vaults/{shared_id}/invites',
            {'username': 'bob', 'ephemeralPub': eph_bob, 'wrappedDek': 'ecdh-bob-v1', 'keyVersion': 1},
            headers=alice_hdr,
        )
        self.assertEqual(st_i_bob, 201)
        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{shared_id}/invites',
                {'username': 'bob', 'ephemeralPub': eph_bob, 'wrappedDek': 'ecdh-bob-v1', 'keyVersion': 1},
                headers=alice_hdr,
            )[0],
            409,
        )

        st_i_carol, inv_carol, _ = self.request(
            'POST',
            f'/api/vaults/{shared_id}/invites',
            {'username': 'carol', 'ephemeralPub': b64_bytes(91), 'wrappedDek': 'ecdh-carol-v1', 'keyVersion': 1},
            headers=alice_hdr,
        )
        self.assertEqual(st_i_carol, 201)

        st_i_dave, inv_dave, _ = self.request(
            'POST',
            f'/api/vaults/{shared_id}/invites',
            {'username': 'dave', 'ephemeralPub': b64_bytes(91), 'wrappedDek': 'ecdh-dave-v1', 'keyVersion': 1},
            headers=alice_hdr,
        )
        self.assertEqual(st_i_dave, 201)

        # Bob legge inviti ricevuti e accetta (altri utenti -> 403)
        st_rec_b, rec_b, _ = self.request('GET', '/api/vault-invites', headers=bob_hdr)
        self.assertEqual(st_rec_b, 200)
        self.assertEqual(len(rec_b['invites']), 1)
        bob_inv_id = rec_b['invites'][0]['id']
        self.assertEqual(rec_b['invites'][0]['ephemeralPub'], eph_bob)

        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{shared_id}/invites/{bob_inv_id}/accept',
                {'wrappedDek': 'hijack'},
                headers=carol_hdr,
            )[0],
            403,
        )
        st_acc_b, acc_b, _ = self.request(
            'POST',
            f'/api/vaults/{shared_id}/invites/{bob_inv_id}/accept',
            {'wrappedDek': 'bob-master-dek-v1'},
            headers=bob_hdr,
        )
        self.assertEqual(st_acc_b, 200)
        self.assertEqual(acc_b['vault']['role'], 'editor')

        # Carol accetta, mentre il non-owner Bob non puo invitare ne vedere pendingInvites altrui
        self.request(
            'POST',
            f'/api/vaults/{shared_id}/invites/{inv_carol["invite"]["id"]}/accept',
            {'wrappedDek': 'carol-master-dek-v1'},
            headers=carol_hdr,
        )
        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{shared_id}/invites',
                {'username': 'dave', 'ephemeralPub': b64_bytes(91), 'wrappedDek': 'x', 'keyVersion': 1},
                headers=bob_hdr,
            )[0],
            403,
        )
        _, mem_bob, _ = self.request('GET', f'/api/vaults/{shared_id}/members', headers=bob_hdr)
        self.assertEqual(mem_bob['pendingInvites'], [])
        _, mem_alice, _ = self.request('GET', f'/api/vaults/{shared_id}/members', headers=alice_hdr)
        self.assertEqual(len(mem_alice['members']), 3)
        self.assertEqual(len(mem_alice['pendingInvites']), 1)

        # Bob registra una push subscription sul vault condiviso e sincronizza v1
        bob_push_keys = webpush.generate_vapid_keys()
        self.assertEqual(
            self.request(
                'PUT',
                f'/api/vaults/{shared_id}/push/subscription',
                {
                    'deviceId': 'dev-bob-0001',
                    'endpoint': 'https://fcm.googleapis.com/fcm/send/bob-shared',
                    'p256dh': bob_push_keys['publicKey'],
                    'auth': webpush.b64url_encode(os.urandom(16)),
                },
                headers=bob_hdr,
            )[0],
            200,
        )
        self.assertEqual(
            self.request(
                'PUT',
                f'/api/vaults/{shared_id}/sync',
                {'baseVersion': 0, 'payload': PAYLOAD_V2_GZIP},
                headers=bob_hdr,
            )[0],
            200,
        )

        # 4. Rimozione Bob con validazioni di sicurezza + rotazione atomica key_version -> 2
        alice_uid = alice['body']['user']['id']
        bob_uid = bob['body']['user']['id']
        carol_uid = carol['body']['user']['id']

        # Rimozione e revoca rispondono solo a DELETE: gli altri metodi non toccano nulla
        for method in ('GET', 'PUT', 'POST'):
            for url in (
                f'/api/vaults/{shared_id}/members/{bob_uid}',
                f'/api/vaults/{shared_id}/invites/{inv_dave["invite"]["id"]}',
            ):
                body = None if method == 'GET' else {'expectedKeyVersion': 1, 'memberDeks': {alice_uid: 'a', carol_uid: 'c'}}
                self.assertEqual(self.request(method, url, body, headers=alice_hdr)[0], 404, (method, url))

        self.assertEqual(
            self.request(
                'DELETE',
                f'/api/vaults/{shared_id}/members/{carol_uid}',
                {'expectedKeyVersion': 1, 'memberDeks': {alice_uid: 'x'}},
                headers=bob_hdr,
            )[0],
            403,
        )
        self.assertEqual(
            self.request(
                'DELETE',
                f'/api/vaults/{shared_id}/members/{bob_uid}',
                {'expectedKeyVersion': 99, 'memberDeks': {alice_uid: 'a', carol_uid: 'c'}},
                headers=alice_hdr,
            )[0],
            409,
        )
        self.assertEqual(
            self.request(
                'DELETE',
                f'/api/vaults/{shared_id}/members/{bob_uid}',
                {'expectedKeyVersion': 1, 'memberDeks': {alice_uid: 'a'}},
                headers=alice_hdr,
            )[0],
            400,
        )

        # Con dati già sul server la rotazione deve portare la copia ricifrata, nella stessa transazione
        v1 = {'format': 'pocketly-encrypted-backup', 'version': 2, 'iv': 'aXY=', 'data': 'b2xk', 'keyVersion': 1}
        v2 = {**v1, 'data': 'bmV3', 'keyVersion': 2}
        sync_url = f'/api/vaults/{shared_id}/sync'
        self.assertEqual(self.request('PUT', sync_url, {'baseVersion': 1, 'payload': v1}, headers=alice_hdr)[0], 200)
        removal = {
            'expectedKeyVersion': 1,
            'memberDeks': {alice_uid: 'alice-dek-v2', carol_uid: 'carol-ecdh-dek-v2'},
        }
        member_url = f'/api/vaults/{shared_id}/members/{bob_uid}'
        self.assertEqual(self.request('DELETE', member_url, removal, headers=alice_hdr)[0], 400)
        for bad in (v1, {'format': 'x'}):
            body = {**removal, 'snapshot': {'baseVersion': 2, 'payload': bad}}
            self.assertEqual(self.request('DELETE', member_url, body, headers=alice_hdr)[0], 400)
        st_old, old_body, _ = self.request(
            'DELETE', member_url, {**removal, 'snapshot': {'baseVersion': 1, 'payload': v2}}, headers=alice_hdr
        )
        self.assertEqual((st_old, old_body['error']), (409, 'sync_conflict'))
        self.assertEqual(self.request('GET', sync_url, headers=bob_hdr)[1]['payload'], v1)

        st_del, del_body, _ = self.request(
            'DELETE', member_url, {**removal, 'snapshot': {'baseVersion': 2, 'payload': v2}}, headers=alice_hdr
        )
        self.assertEqual(st_del, 200, del_body)
        _, after, _ = self.request('GET', sync_url, headers=carol_hdr)
        self.assertEqual((after['version'], after['payload']), (3, v2))
        self.assertEqual(del_body['keyVersion'], 2)

        # Bob subito bloccato (403) su sync, push/config, members; sua push subscription rimossa
        self.assertEqual(self.request('GET', f'/api/vaults/{shared_id}/sync', headers=bob_hdr)[0], 403)
        self.assertEqual(self.request('GET', f'/api/vaults/{shared_id}/push/config', headers=bob_hdr)[0], 403)
        self.assertEqual(self.request('GET', f'/api/vaults/{shared_id}/members', headers=bob_hdr)[0], 403)

        _, push_cfg_after, _ = self.request('GET', f'/api/vaults/{shared_id}/push/config', headers=alice_hdr)
        self.assertEqual(push_cfg_after['devices'], [])

        # Invito pendente di Dave con vecchia keyVersion revocato
        _, dave_pending, _ = self.request('GET', '/api/vault-invites', headers=dave_hdr)
        self.assertEqual(dave_pending['invites'], [])
        self.assertEqual(
            self.request(
                'POST',
                f'/api/vaults/{shared_id}/invites/{inv_dave["invite"]["id"]}/accept',
                {'wrappedDek': 'stale'},
                headers=dave_hdr,
            )[0],
            409,
        )

        # Carol vede la nuova keyVersion e la wrappedDek ECDH aggiornata; sync con keyVersion=1 viene respinta 409
        _, carol_vaults, _ = self.request('GET', '/api/vaults', headers=carol_hdr)
        carol_shared = [v for v in carol_vaults['vaults'] if v['id'] == shared_id][0]
        self.assertEqual(carol_shared['keyVersion'], 2)
        self.assertEqual(carol_shared['wrappedDek'], 'carol-ecdh-dek-v2')

        st_stale_put, stale_put_body, _ = self.request(
            'PUT',
            f'/api/vaults/{shared_id}/sync',
            {'baseVersion': 1, 'payload': PAYLOAD_V2_GZIP},
            headers=carol_hdr,
        )
        self.assertEqual(st_stale_put, 409)
        self.assertEqual(stale_put_body['error'], 'key_version_mismatch')

        payload_v2_rotated = {**PAYLOAD_V2_GZIP, 'keyVersion': 2}
        st_v2_put, v2_put_body, _ = self.request(
            'PUT',
            f'/api/vaults/{shared_id}/sync',
            {'baseVersion': 3, 'payload': payload_v2_rotated},
            headers=alice_hdr,
        )
        self.assertEqual(st_v2_put, 200)
        self.assertEqual(v2_put_body['version'], 4)


if __name__ == '__main__':
    unittest.main()
