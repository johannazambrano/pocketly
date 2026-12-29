import { get, set } from 'idb-keyval'
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import {
  addDays,
  daysSince,
  hasUserData,
  isReminderDue,
  newestBackup,
  plausibleBackup,
  SNOOZE_DAYS,
  withoutLastBackup,
  type BackupMeta,
} from '@/domain/backupReminder'
import { i18n } from '@/i18n'
import { parseBackup } from '@/services/migration'
import { useFinanceStore } from '@/stores/finance'
import { useSyncStore } from '@/stores/sync'
import { MAX_DEVICE_NAME, type LastBackup } from '@/types/models'
import { clonePlain } from '@/utils/clone'
import { fingerprint, stableStringify } from '@/utils/hash'
import { newId } from '@/utils/id'
import { describeDevice } from '@/utils/platform'

const META_KEY = 'backup-meta'

/** Prima l'ultimo backup stava qui, solo su questo dispositivo: al primo avvio passa nei dati. */
interface StoredMeta extends Omit<BackupMeta, 'deviceId'> {
  deviceId?: string
  lastBackupAt?: string | null
  lastBackupHash?: string | null
}

/**
 * Promemoria del backup. L'ultimo backup sta nei dati (`FinanceData.lastBackup`), così con la sincronizzazione vale
 * per tutti i dispositivi; qui restano le cose di questo dispositivo: rinvio, primo avvio e nome.
 */
export const useBackupStore = defineStore('backup', () => {
  const finance = useFinanceStore()
  const sync = useSyncStore()
  const meta = ref<BackupMeta | null>(null)
  const currentHash = ref<string | null>(null)
  const now = ref(new Date())

  /** `parseBackup` mette i dati nella forma che hanno su ogni dispositivo: stessi dati, stessa impronta. */
  const computeHash = () => fingerprint(stableStringify(parseBackup(clonePlain(withoutLastBackup(finance.data)))))

  function refresh() {
    currentHash.value = computeHash()
    now.value = new Date()
  }

  async function persist() {
    try {
      await set(META_KEY, clonePlain(meta.value))
    } catch (e) {
      // Il promemoria è un di più: se non si riesce a salvare, l'app funziona lo stesso.
      console.error('Salvataggio dello stato dei backup non riuscito', e)
    }
  }

  const automaticDeviceName = computed(() => {
    const nav = typeof navigator === 'undefined' ? undefined : navigator
    const kind = describeDevice({ userAgent: nav?.userAgent ?? '', maxTouchPoints: nav?.maxTouchPoints })
    return i18n.global.t(`settings.deviceKinds.${kind}`)
  })
  /** Nome scelto dall'utente, vuoto se vale quello automatico. */
  const deviceName = computed(() => meta.value?.deviceName ?? '')

  const recordOf = (at: string, hash: string, device: BackupMeta): LastBackup => ({
    at,
    hash,
    deviceId: device.deviceId,
    deviceName: device.deviceName ?? automaticDeviceName.value,
  })

  /** Porta nei dati il backup fatto prima che fosse condiviso. Restituisce falso se non si è riusciti a salvarlo. */
  async function moveLegacyBackup(stored: StoredMeta, device: BackupMeta): Promise<boolean> {
    const { lastBackupAt: at, lastBackupHash: hash } = stored
    if (!at || !hash || Number.isNaN(new Date(at).getTime())) return true
    // L'impronta di prima era calcolata sui dati così com'erano: se corrisponde ancora, si passa a quella nuova.
    const unchanged = fingerprint(stableStringify(withoutLastBackup(finance.data))) === hash
    const record = recordOf(at, unchanged ? computeHash() : hash, device)
    if (newestBackup(finance.data.lastBackup, record) !== record) return true
    await finance.setLastBackup(record)
    return !finance.saveError
  }

  async function init() {
    let stored: StoredMeta | undefined
    try {
      stored = await get<StoredMeta>(META_KEY)
    } catch {
      // archivio non leggibile: si riparte da zero
    }
    const own: BackupMeta = {
      startedAt: stored?.startedAt ?? new Date().toISOString(),
      snoozedUntil: stored?.snoozedUntil ?? null,
      deviceId: stored?.deviceId ?? newId(),
      ...(stored?.deviceName ? { deviceName: stored.deviceName } : {}),
    }
    meta.value = own
    const moved = stored ? await moveLegacyBackup(stored, own) : true
    if (moved && (!stored?.deviceId || 'lastBackupAt' in stored)) await persist()

    refresh()
    let timer: ReturnType<typeof setTimeout> | undefined
    watch(
      () => finance.data,
      () => {
        clearTimeout(timer)
        timer = setTimeout(() => (currentHash.value = computeHash()), 500)
      },
      { deep: true },
    )
    // Dati appena arrivati dal server: impronta e ora si aggiornano insieme, senza un lampo del promemoria.
    watch([() => sync.settled, () => finance.data.lastBackup?.at], refresh, { flush: 'sync' })
    // Chi lascia l'app aperta per giorni vede il promemoria comparire al rientro, ma solo dopo aver chiesto al server
    // se nel frattempo un altro dispositivo ha fatto il backup.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return
      void (sync.enabled && sync.available ? sync.syncNow() : Promise.resolve()).then(refresh)
    })
  }

  /** Da chiamare dopo un backup esportato o un ripristino: da questo momento i dati risultano salvati. */
  async function markBackedUp() {
    if (!meta.value) return
    meta.value = { ...meta.value, snoozedUntil: null }
    await finance.setLastBackup(recordOf(new Date().toISOString(), computeHash(), meta.value))
    refresh()
    await persist()
  }

  async function snooze() {
    if (!meta.value) return
    meta.value = { ...meta.value, snoozedUntil: addDays(new Date(), SNOOZE_DAYS).toISOString() }
    await persist()
  }

  /** Vuoto = torna il nome automatico. Vale dal prossimo backup. */
  async function setDeviceName(name: string) {
    if (!meta.value) return
    const { deviceName: _, ...rest } = meta.value
    const clean = name.trim().slice(0, MAX_DEVICE_NAME).trim()
    meta.value = clean ? { ...rest, deviceName: clean } : rest
    await persist()
  }

  const last = computed(() => plausibleBackup(finance.data.lastBackup, now.value))
  const lastBackupAt = computed(() => last.value?.at ?? null)
  const lastBackupDevice = computed(() => last.value?.deviceName ?? null)
  const fromThisDevice = computed(() => !!last.value?.deviceId && last.value.deviceId === meta.value?.deviceId)
  const daysSinceBackup = computed(() => (lastBackupAt.value ? daysSince(lastBackupAt.value, now.value) : null))
  /** Ci sono modifiche non ancora incluse in un backup. */
  const unsaved = computed(() => !!meta.value && currentHash.value !== null && last.value?.hash !== currentHash.value)
  const reminderDue = computed(
    () =>
      !!meta.value &&
      currentHash.value !== null &&
      sync.settled &&
      isReminderDue(meta.value, last.value, currentHash.value, hasUserData(finance.data), now.value),
  )
  /** Giorni di "ritardo" mostrati nel promemoria: dall'ultimo backup oppure, se non c'è mai stato, dall'inizio. */
  const daysOverdue = computed(() => (meta.value ? daysSince(lastBackupAt.value ?? meta.value.startedAt, now.value) : 0))

  return {
    init,
    markBackedUp,
    snooze,
    setDeviceName,
    deviceName,
    automaticDeviceName,
    lastBackupAt,
    lastBackupDevice,
    fromThisDevice,
    daysSinceBackup,
    unsaved,
    reminderDue,
    daysOverdue,
  }
})
