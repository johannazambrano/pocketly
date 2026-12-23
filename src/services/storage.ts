import { get, set } from 'idb-keyval'
import type { FinanceData } from '@/types/models'
import { clonePlain } from '@/utils/clone'
import {
  decryptLocalJson,
  encryptLocalJson,
  FINANCE_DATA_KEY,
  financeDataAad,
  financeDataKey,
  getLocalVaultKey,
  isEncryptedLocalRecord,
  LocalVaultLockedError,
} from './localVault'
import { parseBackup } from './migration'

/**
 * Punto unico di accesso alla persistenza. I dati restano sul dispositivo
 * (IndexedDB, con chiave opzionalmente namespaced per `vaultId` nel multi-vault).
 */
export interface DataStore {
  load(vaultId?: string | null): Promise<FinanceData | null>
  save(data: FinanceData, vaultId?: string | null): Promise<void>
}

const LEGACY_LOCALSTORAGE_KEYS = ['finances_tracker_multiyr', 'finances_tracker_2026']
let activeStorageVaultId: string | null = null

export function setActiveStorageVault(vaultId: string | null): void {
  activeStorageVaultId = vaultId?.trim() || null
}

export function getActiveStorageVault(): string | null {
  return activeStorageVaultId
}

function loadLegacy(): FinanceData | null {
  for (const key of LEGACY_LOCALSTORAGE_KEYS) {
    try {
      const raw = localStorage.getItem(key)
      if (raw) return parseBackup(JSON.parse(raw))
    } catch {
      // dati legacy illeggibili: si prova la chiave successiva
    }
  }
  return null
}

/** I dati salvati così come sono, senza leggerli: per scaricarli quando non si riescono a leggere. */
export async function readStoredDataRaw(vaultId: string | null = activeStorageVaultId): Promise<unknown> {
  const stored = await get<unknown>(financeDataKey(vaultId))
  // Un archivio personale mai copiato (copia non riuscita): da scaricare restano i dati di partenza.
  return stored ?? (vaultId ? await get<unknown>(FINANCE_DATA_KEY) : undefined) ?? null
}

/**
 * Migra una sola volta i dati preesistenti nella chiave di default `'finance-data'`
 * verso `'finance-data:<personalVaultId>'`, lasciando intatta la chiave originale.
 */
export async function migrateDefaultDataToVault(personalVaultId: string): Promise<boolean> {
  const cleanId = personalVaultId.trim()
  if (!cleanId) return false
  const targetKey = financeDataKey(cleanId)
  const existingTarget = await get<unknown>(targetKey)
  if (existingTarget !== undefined && existingTarget !== null) return false
  const rawDefault = await get<unknown>(FINANCE_DATA_KEY)
  if (rawDefault === undefined || rawDefault === null) return false

  let plain: unknown = rawDefault
  if (isEncryptedLocalRecord(rawDefault)) {
    const key = getLocalVaultKey()
    if (!key) throw new LocalVaultLockedError()
    plain = await decryptLocalJson<unknown>(rawDefault, key, financeDataAad(null))
  }
  const key = getLocalVaultKey()
  if (key) {
    await set(targetKey, await encryptLocalJson(clonePlain(plain), key, financeDataAad(cleanId)))
  } else {
    await set(targetKey, clonePlain(plain))
  }
  return true
}

export const deviceDataStore: DataStore = {
  async load(vaultId = activeStorageVaultId) {
    const cleanId = vaultId?.trim() || null
    const stored = await get<unknown>(financeDataKey(cleanId))
    if (stored !== undefined && stored !== null) {
      if (isEncryptedLocalRecord(stored)) {
        const key = getLocalVaultKey()
        if (!key) throw new LocalVaultLockedError()
        const plain = await decryptLocalJson<unknown>(stored, key, financeDataAad(cleanId))
        return parseBackup(plain)
      }
      return parseBackup(stored)
    }
    if (cleanId) return null
    // Se l'app è servita dallo stesso indirizzo del prototipo, recupera i suoi dati.
    return loadLegacy()
  },
  async save(data, vaultId = activeStorageVaultId) {
    const cleanId = vaultId?.trim() || null
    // JSON round-trip: IndexedDB non può clonare i proxy reattivi di Vue.
    const plain = clonePlain(data)
    const key = getLocalVaultKey()
    const targetKey = financeDataKey(cleanId)
    if (key) {
      await set(targetKey, await encryptLocalJson(plain, key, financeDataAad(cleanId)))
      return
    }
    await set(targetKey, plain)
  },
}

/**
 * Chiede al browser di non cancellare automaticamente i dati quando lo spazio
 * scarseggia. Senza questa richiesta, i dati di una PWA poco usata possono
 * essere eliminati.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false
    return (await navigator.storage.persisted()) || (await navigator.storage.persist())
  } catch {
    return false
  }
}
