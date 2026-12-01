#!/usr/bin/env python3
"""CLI di amministrazione self-hosted per inviti e token di reset di Pocketly (PKT-25.5)."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Optional, TextIO

try:
    from server.auth import AuthError, AuthService
    from server.db import Database
except ImportError:
    from auth import AuthError, AuthService  # type: ignore[no-redef]
    from db import Database  # type: ignore[no-redef]

_CLI_FLAGS = frozenset({
    '--create-invite',
    '--create-reset',
    '--list-invites',
    '--revoke-invite',
    '--help',
    '-h',
})


def has_cli_action(argv: Optional[list[str]] = None) -> bool:
    args = sys.argv[1:] if argv is None else argv
    return any(arg.split('=', 1)[0] in _CLI_FLAGS for arg in args)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog='pocketly-sync',
        description='Gestione inviti account e token di ripristino Pocketly.',
    )
    parser.add_argument(
        '--data-dir',
        default=os.environ.get('POCKETLY_DATA_DIR', '/var/lib/pocketly'),
        help='Cartella dati del server (default: POCKETLY_DATA_DIR o /var/lib/pocketly).',
    )
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--create-invite', action='store_true', help='Crea un codice invito monouso.')
    action.add_argument('--list-invites', action='store_true', help='Mostra gli inviti registrati.')
    action.add_argument('--revoke-invite', metavar='INVITE_ID', help='Revoca un invito attivo.')
    action.add_argument('--create-reset', metavar='USERNAME', help='Crea un token di reset Recovery Key monouso.')

    parser.add_argument('--admin', action='store_true', help='Con --create-invite, assegna il ruolo admin.')
    parser.add_argument('--ttl-hours', type=int, default=None, help='Validita in ore.')
    parser.add_argument('--json', action='store_true', help='Stampa il risultato in formato JSON.')
    return parser


def run_cli(
    argv: Optional[list[str]] = None,
    out: Optional[TextIO] = None,
    err: Optional[TextIO] = None,
) -> int:
    out_stream = sys.stdout if out is None else out
    err_stream = sys.stderr if err is None else err
    parser = _build_parser()
    try:
        ns = parser.parse_args(sys.argv[1:] if argv is None else argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2

    token_secret = os.environ.get('POCKETLY_TOKEN_SECRET', '').strip() or None
    data_dir = Path(ns.data_dir)
    try:
        with Database(data_dir) as db:
            auth_service = AuthService(db, token_secret=token_secret)
            if ns.create_invite:
                role = 'admin' if ns.admin else 'member'
                ttl = ns.ttl_hours if ns.ttl_hours is not None else (1 if ns.admin else 24)
                invite = auth_service.create_invite(role=role, ttl_hours=ttl)
                if ns.json:
                    out_stream.write(json.dumps(invite, ensure_ascii=False) + '\n')
                else:
                    out_stream.write(
                        f"Invito {invite['role']} creato (ID: {invite['id']})\n"
                        f"Codice: {invite['code']}\n"
                        f"Scadenza: {invite['expiresAt']}\n"
                    )
                return 0

            if ns.list_invites:
                invites = auth_service.list_invites()
                if ns.json:
                    out_stream.write(json.dumps({'invites': invites}, ensure_ascii=False) + '\n')
                elif not invites:
                    out_stream.write('Nessun invito presente.\n')
                else:
                    for item in invites:
                        out_stream.write(
                            f"{item['id']} | {item['role']} | {item['status']} | scade {item['expiresAt']}\n"
                        )
                return 0

            if ns.revoke_invite:
                ok = auth_service.revoke_invite(ns.revoke_invite)
                if not ok:
                    err_stream.write(f'Invito non trovato o gia consumato/revocato: {ns.revoke_invite}\n')
                    return 1
                if ns.json:
                    out_stream.write(json.dumps({'ok': True, 'id': ns.revoke_invite}, ensure_ascii=False) + '\n')
                else:
                    out_stream.write(f'Invito revocato: {ns.revoke_invite}\n')
                return 0

            if ns.create_reset:
                ttl = ns.ttl_hours if ns.ttl_hours is not None else 1
                reset = auth_service.create_password_reset(ns.create_reset, ttl_hours=ttl)
                if ns.json:
                    out_stream.write(json.dumps(reset, ensure_ascii=False) + '\n')
                else:
                    out_stream.write(
                        f"Token di reset per {reset['username']} (ID: {reset['id']})\n"
                        f"Token: {reset['resetToken']}\n"
                        f"Scadenza: {reset['expiresAt']}\n"
                    )
                return 0
    except (AuthError, ValueError) as exc:
        err_stream.write(f'{exc}\n')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(run_cli())
