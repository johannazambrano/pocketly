---
source-files:
  - server/db.py
  - server/main.py
  - server/cli.py
  - deploy/proxmox/update.sh
  - deploy/proxmox/install-sync.sh
  - deploy/proxmox/pocketly-sync.service
  - src/services/storage.ts
verified: 2026-12-23
---

# Rilascio in produzione della modalità account (PKT-25)

Passaggio dalla versione oggi su `main` (sync con `POCKETLY_SYNC_KEY`, file JSON) a quella con account e SQLite.

## Cosa cambia da solo

- **Server:** al primo avvio importa `current.json`, `history/` e `push.json` in `pocketly.db` e rinomina gli originali
  (`current.json.migrated`, `history-legacy/`, `push.json.migrated`). Versioni, dati cifrati, storico, chiavi VAPID e
  dispositivi registrati restano gli stessi. Se un file è rovinato il server non lo tocca.
- **Sync attuale:** continua a funzionare con la chiave di sempre **finché non esiste il primo account**. Da quel
  momento gli endpoint legacy rispondono 410 per tutti i dispositivi.
- **Dati sui dispositivi:** restano in `'finance-data'`; al primo accesso si copiano nell'archivio personale.

Le correzioni della review non richiedono migrazioni: toccano solo formati della modalità account, mai andati in
produzione. **Database di prova creati con versioni precedenti del ramo vanno invece cancellati** (colonne nuove in
`push_devices`), insieme ai dati del sito nei browser usati per le prove.

## Prima

1. Su ogni dispositivo: sincronizza, poi scarica un backup da *Impostazioni → Dati e backup*.
2. Nel container, copia dati e configurazione del server:
   ```bash
   systemctl stop pocketly-sync
   cp -a /var/lib/pocketly /root/pocketly-dati-prima
   cp -a /etc/pocketly /root/pocketly-etc-prima
   git -C /opt/pocketly rev-parse HEAD > /root/pocketly-commit-prima
   ```

## Aggiornamento

1. `update.sh` come root (aggiorna app, nginx e riavvia il server).
2. `deploy/proxmox/install-sync.sh` come root: crea `POCKETLY_TOKEN_SECRET` in `/etc/pocketly/sync.env` e sistema i
   permessi di `/var/lib/pocketly`. `POCKETLY_SYNC_KEY` resta dov'è.
3. Controlli, **prima** di creare account:
   - `systemctl status pocketly-sync` attivo, `curl -s http://127.0.0.1:8787/api/health` con `"authMode": "legacy"`;
   - su un dispositivo la sincronizzazione riesce e la notifica di prova arriva.

## Passaggio agli account

Quando i controlli sono riusciti: crea l'invito amministratore (`server/cli.py --create-invite --admin`, comando
completo stampato da `install-sync.sh`), registra il primo account **dal dispositivo con i dati più aggiornati** e
salva la Recovery Key. Poi accedi dagli altri dispositivi e riattiva su ciascuno le notifiche.

## Ritorno alla versione precedente

Vale finché non ci sono account: dopo, le modifiche fatte con gli account esistono solo in `pocketly.db` (e sui
dispositivi) e si recuperano dai backup scaricati dall'app.

```bash
systemctl stop pocketly-sync
rm -rf /var/lib/pocketly && cp -a /root/pocketly-dati-prima /var/lib/pocketly
cp -a /root/pocketly-etc-prima/. /etc/pocketly/
git -C /opt/pocketly checkout "$(cat /root/pocketly-commit-prima)"
cd /opt/pocketly && npm ci && npm run build && cp -a dist/. /var/www/pocketly/
systemctl start pocketly-sync
```

Nella copia i file hanno i nomi originali, quindi il server precedente li rilegge così come sono. Prima del
prossimo `update.sh` torna sul ramo con `git -C /opt/pocketly checkout main`.
