import { LOCALES } from '@/i18n'
import { formatReminderMessage, type ScheduledReminder } from '@/domain/notifications'
import type { EncryptedScheduledPushItem, PushDevicePublicInfo } from '@/services/notifications/api'
import { REMINDERS_URL } from '@/services/notifications/browser'
import { encryptWebPushPayload } from '@/services/notifications/webpushCrypto'
import { formatDate } from '@/utils/dates'
import { formatCents } from '@/utils/money'
import { fingerprint, stableStringify } from '@/utils/hash'

/**
 * Preparazione del calendario dei promemoria per le notifiche dal server: testi, impronta per capire se è cambiato
 * e cifratura per ogni dispositivo. Nessuno stato: lo store `notifications` decide quando inviarlo.
 */

/** Il server accetta al massimo questo numero di voci per volta (MAX_PUSH_SCHEDULE in server/main.py). */
export const MAX_SCHEDULE_ITEMS = 5000

type Translate = (key: string, values?: Record<string, unknown>) => string

/** Titolo e testo di un promemoria, con importo e data nel formato della lingua dell'app. */
export function reminderMessage(r: ScheduledReminder, locale: string, t: Translate): { title: string; body: string } {
  const intlTag = LOCALES.find((l) => l.code === locale)?.intl ?? locale
  return formatReminderMessage(r, t, formatCents(r.amount, intlTag), formatDate(r.dueDate, intlTag))
}

/** Il contenuto in chiaro di una notifica push, letto dal push-worker dopo la decifratura. */
export function pushPayload(id: string, title: string, body: string, tag: string): string {
  return JSON.stringify({ id, title, body, tag, url: REMINDERS_URL })
}

/**
 * Impronta del calendario: cambia se cambiano i promemoria, i dispositivi (non il loro ordine) o la lingua.
 * Se è uguale all'ultima inviata, non serve rimandare il calendario.
 */
export function scheduleHash(reminders: ScheduledReminder[], devices: PushDevicePublicInfo[], locale: string): string {
  const scheduleSummary = {
    reminders: reminders.map((r) => ({ id: r.id, fireAt: r.fireAt, amount: r.amount, name: r.expenseName })),
    devices: devices
      .map((d) => ({
        deviceId: d.deviceId,
        p256dh: d.p256dh,
        auth: d.auth,
      }))
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
    locale,
  }
  return fingerprint(stableStringify(scheduleSummary))
}

/**
 * Cifra ogni promemoria per ogni dispositivo. Un dispositivo che non si riesce a cifrare si salta (e si annota).
 * Le voci oltre `MAX_SCHEDULE_ITEMS` restano fuori: `tooMany` lo segnala.
 */
export async function buildEncryptedSchedule(
  reminders: ScheduledReminder[],
  devices: PushDevicePublicInfo[],
  locale: string,
  t: Translate,
): Promise<{ items: EncryptedScheduledPushItem[]; tooMany: boolean }> {
  const encryptedItems: EncryptedScheduledPushItem[] = []
  for (const r of reminders) {
    const msg = reminderMessage(r, locale, t)
    const plaintext = pushPayload(r.id, msg.title, msg.body, r.id)

    for (const device of devices) {
      try {
        const payload = await encryptWebPushPayload(plaintext, device.p256dh, device.auth)
        encryptedItems.push({
          id: r.id,
          deviceId: device.deviceId,
          fireAt: r.fireAt,
          payload,
        })
      } catch (e) {
        console.warn(`Errore cifratura Web Push per dispositivo ${device.deviceId}`, e)
      }
    }
  }
  return {
    items: encryptedItems.slice(0, MAX_SCHEDULE_ITEMS),
    tooMany: encryptedItems.length > MAX_SCHEDULE_ITEMS,
  }
}
