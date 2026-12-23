/**
 * Cifratura AES-256-GCM at-rest per i dati sensibili salvati in IndexedDB
 * (`'finance-data'` e `{ serverKey, state }` dentro `'sync-config'`).
 * Gestisce il detentore in RAM della chiave attiva (`localDataKey`) e le migrazioni
 * atomiche chiaro <-> cifrato senza dipendenze esterne.
 */
import * as idb from 'idb-keyval'
import type { SyncState } from '@/services/sync/engine'
import { base64ToBytes, bytesToBase64 } from '@/utils/base64'
import { clonePlain } from '@/utils/clone'
import { exportVaultDekRaw, importVaultDekRaw, IV_BYTES, randomBytes, toNonExtractableLocalDataKey } from './authCrypto'
import { CryptoUnavailableError, isCryptoAvailable, type DerivedKey } from './backupCrypto'

export const FINANCE_DATA_KEY = 'finance-data'
export const SYNC_CONFIG_KEY = 'sync-config'
export const ACTIVE_VAULT_ID_KEY = 'active-vault-id'

export function financeDataKey(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `${FINANCE_DATA_KEY}:${clean}` : FINANCE_DATA_KEY
}

export function syncConfigKey(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `${SYNC_CONFIG_KEY}:${clean}` : SYNC_CONFIG_KEY
}

export function backupMetaKey(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `backup-meta:${clean}` : 'backup-meta'
}

export function notificationConfigKey(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `notification-config:${clean}` : 'notification-config'
}

export function notificationShownKey(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `notifications-shown:${clean}` : 'notifications-shown'
}

export function isFinanceDataKey(key: unknown): key is string {
  return typeof key === 'string' && (key === FINANCE_DATA_KEY || key.startsWith(`${FINANCE_DATA_KEY}:`))
}

export function isSyncConfigKey(key: unknown): key is string {
  return typeof key === 'string' && (key === SYNC_CONFIG_KEY || key.startsWith(`${SYNC_CONFIG_KEY}:`))
}

function vaultIdFromPrefixedKey(key: string, prefix: string): string | null {
  return key.length > prefix.length + 1 ? key.slice(prefix.length + 1) : null
}

export const LOCAL_ENCRYPTED_FORMAT = 'pocketly-local-encrypted'
export const LOCAL_ENCRYPTED_VERSION = 1
export const LOCAL_SYNC_CONFIG_FORMAT = 'pocketly-local-encrypted-sync-config'

export const LOCAL_VAULT_AAD = {
  financeData: 'pocketly-local-v1:finance-data',
  syncConfig: 'pocketly-local-v1:sync-config',
} as const

export function financeDataAad(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `${LOCAL_VAULT_AAD.financeData}:${clean}` : LOCAL_VAULT_AAD.financeData
}

export function syncConfigAad(vaultId?: string | null): string {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `${LOCAL_VAULT_AAD.syncConfig}:${clean}` : LOCAL_VAULT_AAD.syncConfig
}

export interface EncryptedLocalRecord {
  format: typeof LOCAL_ENCRYPTED_FORMAT
  version: typeof LOCAL_ENCRYPTED_VERSION
  iv: string
  data: string
}

export interface LegacySyncConfigData {
  mode?: 'legacy'
  serverKey: string
  key: DerivedKey
  state: SyncState
}

export interface AccountSyncConfigData {
  mode: 'account'
  vaultId: string
  keyVersion: number
  vaultDek: CryptoKey
  state: SyncState
}

export type SyncConfigData = LegacySyncConfigData | AccountSyncConfigData

export interface LegacyEncryptedSyncConfigRecord {
  format: typeof LOCAL_SYNC_CONFIG_FORMAT
  version: 1
  mode?: 'legacy'
  key: DerivedKey
  encrypted: EncryptedLocalRecord
}

export interface AccountEncryptedSyncConfigRecord {
  format: typeof LOCAL_SYNC_CONFIG_FORMAT
  version: 1
  mode: 'account'
  /** La `vaultDEK` sta dentro `encrypted`: fuori, a app bloccata, basterebbe a decifrare il vault. */
  encrypted: EncryptedLocalRecord
}

export type EncryptedSyncConfigRecord = LegacyEncryptedSyncConfigRecord | AccountEncryptedSyncConfigRecord

export function isAccountSyncConfig(cfg: SyncConfigData | null | undefined): cfg is AccountSyncConfigData {
  return !!cfg && cfg.mode === 'account'
}

export class LocalVaultLockedError extends Error {
  constructor() {
    super('local vault is locked')
    this.name = 'LocalVaultLockedError'
  }
}

export class LocalVaultDecryptError extends Error {
  constructor(message = 'cannot decrypt local vault record') {
    super(message)
    this.name = 'LocalVaultDecryptError'
  }
}

export class LocalVaultFormatError extends Error {
  constructor(reason: string) {
    super(`invalid encrypted local record: ${reason}`)
    this.name = 'LocalVaultFormatError'
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function utf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(text)
  const copy = new Uint8Array(encoded.length)
  copy.set(encoded)
  return copy
}

function isObj(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

function assertCrypto(): void {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
}

function decodeBase64(text: unknown, reason: string): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string' || !text) throw new LocalVaultFormatError(reason)
  try {
    return base64ToBytes(text)
  } catch {
    throw new LocalVaultFormatError('bad base64 encoding')
  }
}

async function writeEntriesAtomically(entries: [IDBValidKey, unknown][]): Promise<void> {
  if (entries.length === 0) return
  if ('setMany' in idb && typeof idb.setMany === 'function') {
    await idb.setMany(entries)
    return
  }
  for (const [k, v] of entries) {
    await idb.set(k, v)
  }
}

// --- Session key in RAM ----------------------------------------------------

let activeVaultKey: CryptoKey | null = null

export function setLocalVaultKey(key: CryptoKey | null): void {
  activeVaultKey = key
}

export function getLocalVaultKey(): CryptoKey | null {
  return activeVaultKey
}

export function clearLocalVaultKey(): void {
  activeVaultKey = null
}

export function isLocalVaultActive(): boolean {
  return activeVaultKey !== null
}

// --- Type guards -----------------------------------------------------------

export function isEncryptedLocalRecord(raw: unknown): raw is EncryptedLocalRecord {
  return isObj(raw) && raw.format === LOCAL_ENCRYPTED_FORMAT
}

export function isEncryptedSyncConfigRecord(raw: unknown): raw is EncryptedSyncConfigRecord {
  return isObj(raw) && raw.format === LOCAL_SYNC_CONFIG_FORMAT
}

// --- Cifratura / decifratura JSON e sync-config ----------------------------

export async function encryptLocalJson(
  value: unknown,
  key: CryptoKey,
  aad: string,
): Promise<EncryptedLocalRecord> {
  assertCrypto()
  const iv = randomBytes(IV_BYTES)
  const plaintext = utf8(JSON.stringify(value))
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, plaintext)
  return {
    format: LOCAL_ENCRYPTED_FORMAT,
    version: LOCAL_ENCRYPTED_VERSION,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipher)),
  }
}

export async function decryptLocalJson<T = unknown>(
  record: EncryptedLocalRecord,
  key: CryptoKey,
  aad: string,
): Promise<T> {
  assertCrypto()
  if (!isEncryptedLocalRecord(record) || record.version !== LOCAL_ENCRYPTED_VERSION) {
    throw new LocalVaultFormatError('unsupported format or version')
  }
  const iv = decodeBase64(record.iv, 'missing iv')
  if (iv.length !== IV_BYTES) throw new LocalVaultFormatError('unexpected iv length')
  const ciphertext = decodeBase64(record.data, 'missing data')
  if (ciphertext.length < 16) throw new LocalVaultFormatError('ciphertext too short')

  let plain: ArrayBuffer
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, ciphertext)
  } catch {
    throw new LocalVaultDecryptError()
  }

  try {
    return JSON.parse(decoder.decode(plain)) as T
  } catch {
    throw new LocalVaultFormatError('decrypted payload is not valid JSON')
  }
}

export async function encryptSyncConfig(
  config: SyncConfigData,
  localKey: CryptoKey,
  vaultId?: string | null,
): Promise<EncryptedSyncConfigRecord> {
  const aad = syncConfigAad(vaultId)
  if (isAccountSyncConfig(config)) {
    if (!config.vaultDek.extractable) {
      throw new LocalVaultFormatError('vaultDEK must be extractable to be protected by the local lock')
    }
    const sensitive = {
      vaultDek: await exportVaultDekRaw(config.vaultDek),
      mode: 'account' as const,
      vaultId: config.vaultId,
      keyVersion: config.keyVersion,
      state: clonePlain(config.state),
    }
    return {
      format: LOCAL_SYNC_CONFIG_FORMAT,
      version: 1,
      mode: 'account',
      encrypted: await encryptLocalJson(sensitive, localKey, aad),
    }
  }
  const sensitive = {
    serverKey: config.serverKey,
    state: clonePlain(config.state),
  }
  return {
    format: LOCAL_SYNC_CONFIG_FORMAT,
    version: 1,
    key: config.key,
    encrypted: await encryptLocalJson(sensitive, localKey, aad),
  }
}

export async function decryptSyncConfig(
  record: EncryptedSyncConfigRecord,
  localKey: CryptoKey,
  vaultId?: string | null,
): Promise<SyncConfigData> {
  if (!isEncryptedSyncConfigRecord(record) || record.version !== 1 || !isEncryptedLocalRecord(record.encrypted)) {
    throw new LocalVaultFormatError('invalid encrypted sync config record')
  }
  const decrypted = await decryptLocalJson<unknown>(record.encrypted, localKey, syncConfigAad(vaultId))
  if (!isObj(decrypted) || !isObj(decrypted.state)) {
    throw new LocalVaultFormatError('invalid decrypted sync config payload')
  }

  if (record.mode === 'account') {
    if (
      typeof decrypted.vaultId !== 'string' ||
      !decrypted.vaultId ||
      typeof decrypted.keyVersion !== 'number' ||
      typeof decrypted.vaultDek !== 'string'
    ) {
      throw new LocalVaultFormatError('invalid decrypted account sync config payload')
    }
    return {
      mode: 'account',
      vaultId: decrypted.vaultId,
      keyVersion: decrypted.keyVersion,
      // Estraibile: a ogni salvataggio torna dentro la parte cifrata.
      vaultDek: await importVaultDekRaw(decrypted.vaultDek, true),
      state: decrypted.state as unknown as SyncState,
    }
  }

  if (!isObj(record.key) || typeof decrypted.serverKey !== 'string') {
    throw new LocalVaultFormatError('invalid decrypted sync config payload')
  }
  return {
    serverKey: decrypted.serverKey,
    key: record.key,
    state: decrypted.state as unknown as SyncState,
  }
}

// --- Migrazioni atomiche chiaro <-> cifrato --------------------------------

function isPlainSyncConfig(raw: unknown): raw is SyncConfigData {
  if (!isObj(raw) || !isObj(raw.state)) return false
  if (raw.mode === 'account') {
    return (
      typeof raw.vaultId === 'string' &&
      typeof raw.keyVersion === 'number' &&
      typeof raw.vaultDek === 'object' &&
      raw.vaultDek !== null
    )
  }
  return typeof raw.serverKey === 'string' && isObj(raw.key)
}

async function collectVaultStorageKeys(knownVaultIds: readonly string[] = []): Promise<{
  financeKeys: string[]
  syncKeys: string[]
}> {
  const financeSet = new Set<string>([FINANCE_DATA_KEY])
  const syncSet = new Set<string>([SYNC_CONFIG_KEY])
  for (const vid of knownVaultIds) {
    if (typeof vid === 'string' && vid.trim()) {
      financeSet.add(financeDataKey(vid))
      syncSet.add(syncConfigKey(vid))
    }
  }
  if ('keys' in idb && typeof idb.keys === 'function') {
    try {
      const allKeys = await idb.keys()
      for (const k of allKeys) {
        if (isFinanceDataKey(k)) financeSet.add(k)
        else if (isSyncConfigKey(k)) syncSet.add(k)
      }
    } catch {
      // Fallback alle chiavi esplicite se l'ispezione chiavi IDB non è supportata.
    }
  }
  return {
    financeKeys: [...financeSet],
    syncKeys: [...syncSet],
  }
}

export async function migrateLocalStorageToEncrypted(
  key: CryptoKey,
  extraEntries: [IDBValidKey, unknown][] = [],
  knownVaultIds: readonly string[] = [],
  resolveVaultDek: (vaultId: string) => CryptoKey | null = () => null,
): Promise<void> {
  const { financeKeys, syncKeys } = await collectVaultStorageKeys(knownVaultIds)
  const entries: [IDBValidKey, unknown][] = []
  /** Collegamenti account di cui nessuno può più dare la chiave: si rifanno al prossimo accesso. */
  const dropped: string[] = []

  for (const fKey of financeKeys) {
    const rawFinance = await idb.get<unknown>(fKey)
    if (rawFinance === undefined || rawFinance === null) continue
    const vaultId = vaultIdFromPrefixedKey(fKey, FINANCE_DATA_KEY)
    const aad = financeDataAad(vaultId)
    if (isEncryptedLocalRecord(rawFinance)) {
      await decryptLocalJson<unknown>(rawFinance, key, aad)
    } else {
      entries.push([fKey, await encryptLocalJson(clonePlain(rawFinance), key, aad)])
    }
  }

  for (const sKey of syncKeys) {
    const rawSync = await idb.get<unknown>(sKey)
    if (rawSync === undefined || rawSync === null) continue
    const vaultId = vaultIdFromPrefixedKey(sKey, SYNC_CONFIG_KEY)
    if (isEncryptedSyncConfigRecord(rawSync)) {
      await decryptSyncConfig(rawSync, key, vaultId)
    } else if (isPlainSyncConfig(rawSync)) {
      if (!isAccountSyncConfig(rawSync)) {
        entries.push([sKey, await encryptSyncConfig(rawSync, key, vaultId)])
        continue
      }
      // Su disco la DEK non è estraibile: ne serve una copia riaperta con la Master Password.
      const vaultDek = resolveVaultDek(rawSync.vaultId) ?? (rawSync.vaultDek.extractable ? rawSync.vaultDek : null)
      if (vaultDek) entries.push([sKey, await encryptSyncConfig({ ...rawSync, vaultDek }, key, vaultId)])
      else dropped.push(sKey)
    } else {
      throw new LocalVaultFormatError('unrecognized sync-config format during encryption migration')
    }
  }

  entries.push(...extraEntries)
  await writeEntriesAtomically(entries)
  for (const sKey of dropped) await idb.del(sKey)
}

export async function migrateLocalStorageToPlaintext(
  key: CryptoKey,
  extraEntries: [IDBValidKey, unknown][] = [],
  knownVaultIds: readonly string[] = [],
): Promise<void> {
  const { financeKeys, syncKeys } = await collectVaultStorageKeys(knownVaultIds)
  const entries: [IDBValidKey, unknown][] = []

  for (const fKey of financeKeys) {
    const rawFinance = await idb.get<unknown>(fKey)
    if (rawFinance !== undefined && rawFinance !== null && isEncryptedLocalRecord(rawFinance)) {
      const vaultId = vaultIdFromPrefixedKey(fKey, FINANCE_DATA_KEY)
      const plainFinance = await decryptLocalJson<unknown>(rawFinance, key, financeDataAad(vaultId))
      entries.push([fKey, plainFinance])
    }
  }

  for (const sKey of syncKeys) {
    const rawSync = await idb.get<unknown>(sKey)
    if (rawSync !== undefined && rawSync !== null && isEncryptedSyncConfigRecord(rawSync)) {
      const vaultId = vaultIdFromPrefixedKey(sKey, SYNC_CONFIG_KEY)
      const plainSync = await decryptSyncConfig(rawSync, key, vaultId)
      // Senza blocco la chiave torna su disco in forma non estraibile.
      const plain = isAccountSyncConfig(plainSync)
        ? { ...plainSync, vaultDek: await toNonExtractableLocalDataKey(plainSync.vaultDek) }
        : plainSync
      entries.push([sKey, { ...plain, state: clonePlain(plain.state) }])
    }
  }

  entries.push(...extraEntries)
  await writeEntriesAtomically(entries)
}
