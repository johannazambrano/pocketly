"""Test unitari per la persistenza SQLite WAL multi-tenant e la migrazione da JSON legacy (PKT-25.4)."""
import json
import os
import sqlite3
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import db as db_mod  # noqa: E402
import main  # noqa: E402
import webpush  # noqa: E402

PAYLOAD = {
    'format': 'pocketly-encrypted-backup',
    'version': 1,
    'kdf': 'PBKDF2-SHA256',
    'iterations': 600000,
    'salt': 'c2FsdA==',
    'iv': 'aXY=',
    'data': 'ZGF0YQ==',
}


def make_encrypted_push_payload() -> str:
    ephemeral = webpush.generate_vapid_keys()
    as_pub = webpush.b64url_decode(ephemeral['publicKey'])
    return webpush.b64url_encode(
        os.urandom(16) + (4096).to_bytes(4, 'big') + (65).to_bytes(1, 'big') + as_pub + os.urandom(32)
    )


class SqliteDatabaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_schema_pragma_wal_tabelle_e_indici(self):
        with db_mod.Database(self.data_dir) as database:
            conn = database.connection()
            journal_mode = conn.execute('PRAGMA journal_mode;').fetchone()[0]
            foreign_keys = conn.execute('PRAGMA foreign_keys;').fetchone()[0]
            busy_timeout = conn.execute('PRAGMA busy_timeout;').fetchone()[0]

            self.assertEqual(str(journal_mode).lower(), 'wal')
            self.assertEqual(foreign_keys, 1)
            self.assertEqual(busy_timeout, 5000)

            tables = {
                row['name']
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'").fetchall()
            }
            expected_tables = {
                'schema_meta',
                'users',
                'invites',
                'password_resets',
                'sessions',
                'vaults',
                'vault_members',
                'vault_invites',
                'sync_state',
                'sync_history',
                'push_meta',
                'push_devices',
                'push_schedule',
                'push_sent',
            }
            self.assertTrue(expected_tables.issubset(tables))

            indexes = {
                row['name']
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'index'").fetchall()
            }
            self.assertIn('idx_push_schedule_fire_at', indexes)
            self.assertIn('idx_sessions_token_family', indexes)

            meta = conn.execute("SELECT value FROM schema_meta WHERE key = 'schema_version'").fetchone()
            self.assertIsNotNone(meta)
            self.assertEqual(meta['value'], str(db_mod.SCHEMA_VERSION))
            self.assertFalse(database.has_users())

    def test_vincoli_foreign_key_e_cascade(self):
        with db_mod.Database(self.data_dir) as database:
            # Inserimento in push_devices per un vault inesistente fallisce per FK
            with self.assertRaises(sqlite3.IntegrityError):
                with database.transaction() as conn:
                    conn.execute(
                        """
                        INSERT INTO push_devices(vault_id, device_id, user_id, endpoint, p256dh, auth, updated_at)
                        VALUES (?, ?, NULL, ?, ?, ?, ?)
                        """,
                        ('missing-vault', 'dev-12345678', 'https://fcm.googleapis.com/1', 'pub', 'auth', '2026-12-01T10:00:00Z'),
                    )

            # Inserimento schedulazione per un device inesistente fallisce per FK composta
            with self.assertRaises(sqlite3.IntegrityError):
                with database.transaction() as conn:
                    conn.execute(
                        """
                        INSERT INTO push_schedule(vault_id, id, device_id, fire_at, payload)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (db_mod.LEGACY_VAULT_ID, 'rem-1', 'dev-inesistente', 1800000000, 'payload'),
                    )

            # ON DELETE CASCADE su vaults rimuove sync_state, devices e schedule collegati
            database.ensure_vault('vault-cascade', kind='shared', name='Famiglia')
            store = main.Store(self.data_dir, db=database)
            push = main.PushStore(self.data_dir, db=database, sender=lambda *a, **k: 201)
            client_keys = webpush.generate_vapid_keys()
            push.upsert_subscription(
                'dev-12345678',
                'https://fcm.googleapis.com/send/1',
                client_keys['publicKey'],
                webpush.b64url_encode(os.urandom(16)),
                vault_id='vault-cascade',
            )
            push.replace_schedule(
                [{'id': 'rem-1', 'deviceId': 'dev-12345678', 'fireAt': int(time.time()) + 60, 'payload': make_encrypted_push_payload()}],
                vault_id='vault-cascade',
            )
            store.save(0, PAYLOAD, vault_id='vault-cascade')

            with database.transaction() as conn:
                conn.execute('DELETE FROM vaults WHERE id = ?', ('vault-cascade',))

            conn = database.connection()
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM sync_state WHERE vault_id = 'vault-cascade'").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM push_devices WHERE vault_id = 'vault-cascade'").fetchone()[0], 0)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM push_schedule WHERE vault_id = 'vault-cascade'").fetchone()[0], 0)

    def test_isolamento_multi_vault_sync_e_push(self):
        sent_calls: list[tuple[str, str]] = []

        def fake_sender(endpoint: str, payload_b64: str, vapid: dict, ttl: int = 86400) -> int:
            sent_calls.append((endpoint, payload_b64))
            return 201

        with db_mod.Database(self.data_dir) as database:
            store = main.Store(self.data_dir, db=database)
            push = main.PushStore(self.data_dir, sender=fake_sender, db=database)

            # Sync isolata per vault_id
            saved_a, ver_a = store.save(0, {**PAYLOAD, 'iv': 'iv-vault-a'}, vault_id='vault-a')
            saved_b, ver_b = store.save(0, {**PAYLOAD, 'iv': 'iv-vault-b'}, vault_id='vault-b')
            self.assertEqual((saved_a, ver_a), (True, 1))
            self.assertEqual((saved_b, ver_b), (True, 1))
            self.assertEqual(store.read(vault_id='vault-a')['payload']['iv'], 'iv-vault-a')
            self.assertEqual(store.read(vault_id='vault-b')['payload']['iv'], 'iv-vault-b')
            self.assertIsNone(store.read()['payload'])  # legacy-default resta vuoto

            # Retention storico isolata per vault
            for v in range(1, main.HISTORY_KEEP + 4):
                store.save(v, {**PAYLOAD, 'iv': f'a-{v}'}, vault_id='vault-a')
            self.assertEqual(len(store.history_versions(vault_id='vault-a')), main.HISTORY_KEEP)
            self.assertEqual(store.history_versions(vault_id='vault-b'), [])

            # Push isolato per vault_id (stesso deviceId ammesso su due vault diversi senza interferenze)
            k1 = webpush.generate_vapid_keys()['publicKey']
            k2 = webpush.generate_vapid_keys()['publicKey']
            auth1 = webpush.b64url_encode(os.urandom(16))
            auth2 = webpush.b64url_encode(os.urandom(16))

            push.upsert_subscription('device-shared-id', 'https://fcm.googleapis.com/a', k1, auth1, vault_id='vault-a')
            push.upsert_subscription('device-shared-id', 'https://web.push.apple.com/b', k2, auth2, vault_id='vault-b')
            self.assertEqual(len(push.config(vault_id='vault-a')['devices']), 1)
            self.assertEqual(push.config(vault_id='vault-a')['devices'][0]['p256dh'], k1)
            self.assertEqual(push.config(vault_id='vault-b')['devices'][0]['p256dh'], k2)

            # Eviction MAX_PUSH_DEVICES su vault-a non tocca vault-b
            for i in range(main.MAX_PUSH_DEVICES):
                push.upsert_subscription(f'extra-dev-{i:02d}', f'https://fcm.googleapis.com/{i}', k1, auth1, vault_id='vault-a')
            self.assertEqual(len(push.config(vault_id='vault-a')['devices']), main.MAX_PUSH_DEVICES)
            self.assertEqual(len(push.config(vault_id='vault-b')['devices']), 1)

            # Rimozione subscription da vault-a non tocca vault-b
            for dev in push.config(vault_id='vault-a')['devices']:
                push.remove_subscription(dev['deviceId'], vault_id='vault-a')
            self.assertEqual(push.config(vault_id='vault-a')['devices'], [])
            self.assertEqual(len(push.config(vault_id='vault-b')['devices']), 1)

            # Dispatch su vault-b
            now_ts = int(time.time())
            p_enc = make_encrypted_push_payload()
            scheduled = push.replace_schedule(
                [{'id': 'rem-b1', 'deviceId': 'device-shared-id', 'fireAt': now_ts - 5, 'payload': p_enc}],
                vault_id='vault-b',
            )
            self.assertEqual(scheduled, 1)
            self.assertEqual(push.dispatch_due(now_ts=now_ts), 1)
            self.assertEqual(len(sent_calls), 1)
            self.assertEqual(sent_calls[0][0], 'https://web.push.apple.com/b')

    def test_concorrenza_wal_multithread(self):
        with db_mod.Database(self.data_dir) as database:
            store = main.Store(self.data_dir, db=database)
            push = main.PushStore(self.data_dir, sender=lambda *a, **k: 201, db=database)
            errors: list[BaseException] = []
            saved_versions: list[tuple[str, int]] = []
            lock = threading.Lock()

            def sync_worker(vid: str) -> None:
                try:
                    for expected_v in range(10):
                        ok, ver = store.save(expected_v, {**PAYLOAD, 'iv': f'{vid}-{expected_v}'}, vault_id=vid)
                        self.assertTrue(ok)
                        with lock:
                            saved_versions.append((vid, ver))
                        store.read(vault_id=vid)
                except BaseException as exc:
                    errors.append(exc)

            def contention_worker(idx: int) -> None:
                try:
                    for step in range(8):
                        ok, _ = store.save(step, {**PAYLOAD, 'iv': f'shared-{idx}-{step}'}, vault_id='contended-vault')
                        if ok:
                            with lock:
                                saved_versions.append(('contended', step + 1))
                        store.read(vault_id='contended-vault')
                except BaseException as exc:
                    errors.append(exc)

            def push_worker(idx: int) -> None:
                try:
                    pub = webpush.generate_vapid_keys()['publicKey']
                    auth = webpush.b64url_encode(os.urandom(16))
                    dev_id = f'concurrent-dev-{idx}'
                    push.upsert_subscription(dev_id, f'https://fcm.googleapis.com/{idx}', pub, auth, vault_id=f'pv-{idx}')
                    push.replace_schedule(
                        [{'id': f'r-{idx}', 'deviceId': dev_id, 'fireAt': int(time.time()) + 120, 'payload': make_encrypted_push_payload()}],
                        vault_id=f'pv-{idx}',
                    )
                    push.config(vault_id=f'pv-{idx}')
                except BaseException as exc:
                    errors.append(exc)

            threads = [
                *[threading.Thread(target=sync_worker, args=(f'v-{i}',)) for i in range(4)],
                *[threading.Thread(target=contention_worker, args=(i,)) for i in range(3)],
                *[threading.Thread(target=push_worker, args=(i,)) for i in range(4)],
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10)

            self.assertEqual(errors, [])
            for i in range(4):
                self.assertEqual(store.read(vault_id=f'v-{i}')['version'], 10)
            self.assertEqual(store.read(vault_id='contended-vault')['version'], 8)
            contended_wins = [v for tag, v in saved_versions if tag == 'contended']
            self.assertEqual(sorted(contended_wins), list(range(1, 9)))

    def test_migrazione_zero_data_loss_e_idempotenza(self):
        legacy_current = {
            'version': 7,
            'updatedAt': '2026-11-30T21:00:00+00:00',
            'payload': {**PAYLOAD, 'iv': 'legacy-iv-7'},
        }
        (self.data_dir / 'current.json').write_text(json.dumps(legacy_current), encoding='utf-8')
        history_dir = self.data_dir / 'history'
        history_dir.mkdir()
        (history_dir / 'v000005.json').write_text(json.dumps({**PAYLOAD, 'iv': 'legacy-iv-5'}), encoding='utf-8')
        (history_dir / 'v000006.json').write_text(json.dumps({**PAYLOAD, 'iv': 'legacy-iv-6'}), encoding='utf-8')

        vapid = webpush.generate_vapid_keys()
        p256dh = webpush.generate_vapid_keys()['publicKey']
        auth = webpush.b64url_encode(os.urandom(16))
        enc_payload = make_encrypted_push_payload()
        future_ts = int(time.time()) + 3600
        legacy_push = {
            'vapid': vapid,
            'devices': {
                'dev-legacy-1': {
                    'deviceId': 'dev-legacy-1',
                    'endpoint': 'https://fcm.googleapis.com/fcm/send/legacy',
                    'p256dh': p256dh,
                    'auth': auth,
                    'updatedAt': '2026-11-30T21:00:00+00:00',
                }
            },
            'schedule': [
                {'id': 'rem-legacy', 'deviceId': 'dev-legacy-1', 'fireAt': future_ts, 'payload': enc_payload},
            ],
            'sent': {'rem-old@dev-legacy-1': int(time.time()) - 100},
        }
        (self.data_dir / 'push.json').write_text(json.dumps(legacy_push), encoding='utf-8')

        with db_mod.Database(self.data_dir) as database:
            store = main.Store(self.data_dir, db=database)
            push = main.PushStore(self.data_dir, sender=lambda *a, **k: 201, db=database)

            # Verifica dati migrati
            cur = store.read()
            self.assertEqual(cur['version'], 7)
            self.assertEqual(cur['updatedAt'], '2026-11-30T21:00:00+00:00')
            self.assertEqual(cur['payload']['iv'], 'legacy-iv-7')
            self.assertEqual(store.history_versions(), [5, 6])
            self.assertEqual(store.read_history(5)['iv'], 'legacy-iv-5')

            push_data = push._read_unlocked()
            self.assertEqual(push_data['vapid'], vapid)
            self.assertIn('dev-legacy-1', push_data['devices'])
            self.assertEqual(len(push_data['schedule']), 1)
            self.assertEqual(push_data['schedule'][0]['id'], 'rem-legacy')
            self.assertIn('rem-old@dev-legacy-1', push_data['sent'])

            # I file legacy vengono archiviati, mai cancellati
            self.assertFalse((self.data_dir / 'current.json').exists())
            self.assertTrue((self.data_dir / 'current.json.migrated').is_file())
            self.assertFalse((self.data_dir / 'push.json').exists())
            self.assertTrue((self.data_dir / 'push.json.migrated').is_file())
            self.assertFalse((self.data_dir / 'history').exists())
            self.assertTrue((self.data_dir / 'history-legacy' / 'v000005.json').is_file())
            self.assertTrue((self.data_dir / 'history-legacy' / 'v000006.json').is_file())

            # Salvataggio successivo su versione 7 avanza a 8
            self.assertEqual(store.save(7, {**PAYLOAD, 'iv': 'new-iv-8'}), (True, 8))

        # Riapertura idempotente su DB già migrato
        with db_mod.Database(self.data_dir) as database2:
            self.assertFalse(database2.migrate_legacy_sync())
            self.assertFalse(database2.migrate_legacy_push())
            store2 = main.Store(self.data_dir, db=database2)
            self.assertEqual(store2.read()['version'], 8)
            self.assertEqual(store2.read()['payload']['iv'], 'new-iv-8')

    def test_migrazione_current_json_corrotto_non_cancella_file(self):
        bad_text = '{ broken current json'
        (self.data_dir / 'current.json').write_text(bad_text, encoding='utf-8')
        with db_mod.Database(self.data_dir) as database:
            with self.assertRaises(ValueError):
                database.migrate_legacy_sync()
        self.assertEqual((self.data_dir / 'current.json').read_text(encoding='utf-8'), bad_text)
        self.assertFalse((self.data_dir / 'current.json.migrated').exists())


if __name__ == '__main__':
    unittest.main()
