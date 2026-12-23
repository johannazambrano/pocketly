import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultData } from '@/domain/defaults'
import { generateLocalDataKey, randomBytes } from './authCrypto'
import { deriveBackupKey } from './backupCrypto'
import {
  backupMetaKey,
  clearLocalVaultKey,
  decryptLocalJson,
  decryptSyncConfig,
  encryptLocalJson,
  encryptSyncConfig,
  FINANCE_DATA_KEY,
  financeDataKey,
  getLocalVaultKey,
  isAccountSyncConfig,
  isEncryptedLocalRecord,
  isEncryptedSyncConfigRecord,
  isLocalVaultActive,
  LOCAL_ENCRYPTED_FORMAT,
  LOCAL_VAULT_AAD,
  LocalVaultDecryptError,
  LocalVaultFormatError,
  migrateLocalStorageToEncrypted,
  migrateLocalStorageToPlaintext,
  notificationConfigKey,
  notificationShownKey,
  setLocalVaultKey,
  SYNC_CONFIG_KEY,
  syncConfigKey,
  type LegacyEncryptedSyncConfigRecord,
  type LegacySyncConfigData,
  type SyncConfigData,
} from './localVault'

const idbStore = new Map<IDBValidKey, unknown>()
const setManySpy = vi.fn(async (entries: [IDBValidKey, unknown][]) => {
  for (const [k, v] of entries) idbStore.set(k, v)
})
const setSpy = vi.fn(async (key: IDBValidKey, value: unknown) => {
  idbStore.set(key, value)
})

vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: IDBValidKey) => idbStore.get(key)),
  set: (key: IDBValidKey, value: unknown) => setSpy(key, value),
  setMany: (entries: [IDBValidKey, unknown][]) => setManySpy(entries),
  keys: vi.fn(async () => [...idbStore.keys()]),
  del: vi.fn(async (key: IDBValidKey) => {
    idbStore.delete(key)
  }),
}))

describe('localVault — cifratura at-rest e gestione chiave in RAM', () => {
  beforeEach(() => {
    clearLocalVaultKey()
    idbStore.clear()
    setManySpy.mockClear()
    setSpy.mockClear()
  })

  it('mantiene e azzera correttamente localDataKey in RAM', async () => {
    expect(isLocalVaultActive()).toBe(false)
    expect(getLocalVaultKey()).toBeNull()

    const key = await generateLocalDataKey(false)
    setLocalVaultKey(key)
    expect(isLocalVaultActive()).toBe(true)
    expect(getLocalVaultKey()).toBe(key)

    clearLocalVaultKey()
    expect(isLocalVaultActive()).toBe(false)
    expect(getLocalVaultKey()).toBeNull()
  })

  it('cifra e decifra JSON con AES-256-GCM e AAD dedicato', async () => {
    const key = await generateLocalDataKey(false)
    const sample = { nota: 'Spesa caffè ☕', amount: 450, date: '2026-11-30' }

    const rec = await encryptLocalJson(sample, key, LOCAL_VAULT_AAD.financeData)
    expect(rec.format).toBe(LOCAL_ENCRYPTED_FORMAT)
    expect(isEncryptedLocalRecord(rec)).toBe(true)
    expect(JSON.stringify(rec)).not.toContain('caffè')
    expect(JSON.stringify(rec)).not.toContain('450')

    const rec2 = await encryptLocalJson(sample, key, LOCAL_VAULT_AAD.financeData)
    expect(rec2.iv).not.toBe(rec.iv)
    expect(rec2.data).not.toBe(rec.data)

    const back = await decryptLocalJson<typeof sample>(rec, key, LOCAL_VAULT_AAD.financeData)
    expect(back).toEqual(sample)
  })

  it('rifiuta chiave errata, AAD sbagliato, ciphertext alterato e record malformati', async () => {
    const key1 = await generateLocalDataKey(false)
    const key2 = await generateLocalDataKey(false)
    const rec = await encryptLocalJson({ ok: true }, key1, LOCAL_VAULT_AAD.financeData)

    await expect(decryptLocalJson(rec, key2, LOCAL_VAULT_AAD.financeData)).rejects.toBeInstanceOf(
      LocalVaultDecryptError,
    )
    await expect(decryptLocalJson(rec, key1, LOCAL_VAULT_AAD.syncConfig)).rejects.toBeInstanceOf(
      LocalVaultDecryptError,
    )

    const bytes = Uint8Array.from(atob(rec.data), (c) => c.charCodeAt(0))
    bytes[0] = bytes[0]! ^ 1
    const tampered = { ...rec, data: btoa(String.fromCharCode(...bytes)) }
    await expect(decryptLocalJson(tampered, key1, LOCAL_VAULT_AAD.financeData)).rejects.toBeInstanceOf(
      LocalVaultDecryptError,
    )

    await expect(decryptLocalJson({ ...rec, version: 2 as 1 }, key1, LOCAL_VAULT_AAD.financeData)).rejects.toBeInstanceOf(
      LocalVaultFormatError,
    )
    await expect(decryptLocalJson({ ...rec, iv: 'invalid!' }, key1, LOCAL_VAULT_AAD.financeData)).rejects.toBeInstanceOf(
      LocalVaultFormatError,
    )
    await expect(decryptLocalJson({ ...rec, iv: btoa('short') }, key1, LOCAL_VAULT_AAD.financeData)).rejects.toBeInstanceOf(
      LocalVaultFormatError,
    )
    // Ciphertext valido solo come lunghezza ma < 16 byte tag
    await expect(
      decryptLocalJson({ ...rec, data: btoa('tiny') }, key1, LOCAL_VAULT_AAD.financeData),
    ).rejects.toBeInstanceOf(LocalVaultFormatError)

    // Payload decifrato che non è JSON valido
    const notJsonIv = randomBytes(12)
    const notJsonCipher = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: notJsonIv, additionalData: new TextEncoder().encode(LOCAL_VAULT_AAD.financeData) },
      key1,
      new TextEncoder().encode('non-e-json'),
    )
    await expect(
      decryptLocalJson(
        {
          format: LOCAL_ENCRYPTED_FORMAT,
          version: 1,
          iv: btoa(String.fromCharCode(...notJsonIv)),
          data: btoa(String.fromCharCode(...new Uint8Array(notJsonCipher))),
        },
        key1,
        LOCAL_VAULT_AAD.financeData,
      ),
    ).rejects.toBeInstanceOf(LocalVaultFormatError)
  })

  it('cifra serverKey e SyncState.base dentro sync-config lasciando fuori solo DerivedKey', async () => {
    const localKey = await generateLocalDataKey(false)
    const derived = await deriveBackupKey('sync-passphrase', undefined, 100_000)
    const baseData = createDefaultData('it')
    baseData.oneTimeExpenses.push({
      id: 'exp-1',
      name: 'Affitto segreto',
      amount: 95000,
      date: '2026-11-30',
      categoryId: baseData.categories[0]!.id,
      paymentMethodId: baseData.paymentMethods[0]!.id,
      notes: 'riservato',
      tagIds: [],
    })

    const cfg: LegacySyncConfigData = {
      serverKey: 'chiave-server-super-segreta-da-32-char',
      key: derived,
      state: { version: 7, base: baseData, lastSyncedAt: '2026-11-30T10:00:00Z' },
    }

    const encrypted = (await encryptSyncConfig(cfg, localKey)) as LegacyEncryptedSyncConfigRecord
    expect(isEncryptedSyncConfigRecord(encrypted)).toBe(true)
    expect(encrypted.key).toBe(derived)
    expect(encrypted.key.key.extractable).toBe(false)

    const serialized = JSON.stringify(encrypted)
    expect(serialized).not.toContain('chiave-server-super-segreta')
    expect(serialized).not.toContain('Affitto segreto')
    expect(serialized).not.toContain('95000')
    expect('serverKey' in encrypted).toBe(false)
    expect('state' in encrypted).toBe(false)

    const back = await decryptSyncConfig(encrypted, localKey)
    expect(isAccountSyncConfig(back)).toBe(false)
    if (!isAccountSyncConfig(back)) {
      expect(back.serverKey).toBe(cfg.serverKey)
      expect(back.key).toBe(derived)
    }
    expect(back.state).toEqual(cfg.state)

    const otherKey = await generateLocalDataKey(false)
    await expect(decryptSyncConfig(encrypted, otherKey)).rejects.toBeInstanceOf(LocalVaultDecryptError)
  })

  it('migra atomicamente chiaro <-> cifrato sia finance-data sia sync-config', async () => {
    const localKey = await generateLocalDataKey(false)
    const derived = await deriveBackupKey('sync-password', undefined, 100_000)
    const financeData = createDefaultData('it')
    financeData.oneTimeExpenses.push({
      id: 'e1',
      name: 'Spesa riservata',
      amount: 1234,
      date: '2026-11-30',
      categoryId: financeData.categories[0]!.id,
      paymentMethodId: financeData.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    const plainSync: SyncConfigData = {
      serverKey: 'server-key-chiaro',
      key: derived,
      state: { version: 3, base: financeData, lastSyncedAt: '2026-11-30T12:00:00Z' },
    }

    idbStore.set(FINANCE_DATA_KEY, financeData)
    idbStore.set(SYNC_CONFIG_KEY, plainSync)

    // Migrazione chiaro -> cifrato + scrittura atomica di config aggiuntiva in una sola setMany
    await migrateLocalStorageToEncrypted(localKey, [['auth-local-config', { enabled: true }]])
    expect(setManySpy).toHaveBeenCalledTimes(1)

    const encFin = idbStore.get(FINANCE_DATA_KEY)
    const encSync = idbStore.get(SYNC_CONFIG_KEY)
    expect(isEncryptedLocalRecord(encFin)).toBe(true)
    expect(isEncryptedSyncConfigRecord(encSync)).toBe(true)
    expect(idbStore.get('auth-local-config')).toEqual({ enabled: true })
    expect(JSON.stringify(encFin)).not.toContain('Spesa riservata')
    expect(JSON.stringify(encSync)).not.toContain('server-key-chiaro')

    // Idempotenza con la stessa chiave
    setManySpy.mockClear()
    await migrateLocalStorageToEncrypted(localKey)
    expect(setManySpy).not.toHaveBeenCalled()

    // Chiave errata durante la migrazione verso chiaro non scrive nulla in IndexedDB
    const wrongKey = await generateLocalDataKey(false)
    await expect(migrateLocalStorageToPlaintext(wrongKey)).rejects.toBeInstanceOf(LocalVaultDecryptError)
    expect(isEncryptedLocalRecord(idbStore.get(FINANCE_DATA_KEY))).toBe(true)
    expect(isEncryptedSyncConfigRecord(idbStore.get(SYNC_CONFIG_KEY))).toBe(true)

    // Migrazione inversa cifrato -> chiaro con chiave corretta
    await migrateLocalStorageToPlaintext(localKey)
    expect(idbStore.get(FINANCE_DATA_KEY)).toEqual(financeData)
    expect(idbStore.get(SYNC_CONFIG_KEY)).toEqual(plainSync)
  })

  it('cifra e decifra AccountSyncConfigData (vaultId, keyVersion e vaultDek dentro la parte cifrata)', async () => {
    const localKey = await generateLocalDataKey(false)
    const vaultDek = await generateLocalDataKey(true)
    const baseData = createDefaultData('it')
    baseData.oneTimeExpenses.push({
      id: 'acc-1',
      name: 'Spesa account privata',
      amount: 4200,
      date: '2026-12-01',
      categoryId: baseData.categories[0]!.id,
      paymentMethodId: baseData.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    const accountCfg: SyncConfigData = {
      mode: 'account',
      vaultId: 'vault-uuid-123',
      keyVersion: 2,
      vaultDek,
      state: { version: 9, base: baseData, lastSyncedAt: '2026-12-01T10:00:00Z' },
    }
    const encrypted = await encryptSyncConfig(accountCfg, localKey)
    expect(isEncryptedSyncConfigRecord(encrypted)).toBe(true)
    expect(JSON.stringify(encrypted)).not.toContain('vault-uuid-123')
    expect(JSON.stringify(encrypted)).not.toContain('Spesa account privata')
    // Nessuna chiave utilizzabile fuori dalla parte cifrata: a app bloccata non si decifra il vault
    expect(Object.values(encrypted).some((v) => v instanceof CryptoKey)).toBe(false)

    const back = await decryptSyncConfig(encrypted, localKey)
    expect(isAccountSyncConfig(back)).toBe(true)
    if (isAccountSyncConfig(back)) {
      expect(back.vaultId).toBe('vault-uuid-123')
      expect(back.keyVersion).toBe(2)
      const raw = async (k: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey('raw', k))
      expect(await raw(back.vaultDek)).toEqual(await raw(vaultDek))
    }
    expect(back.state).toEqual(accountCfg.state)
  })

  it('isola e migra atomicamente le chiavi multi-vault (finance-data:<id> e sync-config:<id>)', async () => {
    expect(financeDataKey()).toBe('finance-data')
    expect(financeDataKey('v-casa')).toBe('finance-data:v-casa')
    expect(syncConfigKey('v-casa')).toBe('sync-config:v-casa')
    expect(backupMetaKey('v-casa')).toBe('backup-meta:v-casa')
    expect(notificationConfigKey('v-casa')).toBe('notification-config:v-casa')
    expect(notificationShownKey('v-casa')).toBe('notifications-shown:v-casa')

    const localKey = await generateLocalDataKey(false)
    const vaultDek = await generateLocalDataKey(true)
    const dDefault = createDefaultData('it')
    const dShared = createDefaultData('it')
    dShared.oneTimeExpenses.push({
      id: 'shared-exp-1',
      name: 'Bolletta luce condivisa',
      amount: 8500,
      date: '2026-12-02',
      categoryId: dShared.categories[0]!.id,
      paymentMethodId: dShared.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })

    const sharedSync: SyncConfigData = {
      mode: 'account',
      vaultId: 'v-casa',
      keyVersion: 1,
      vaultDek,
      state: { version: 4, base: dShared, lastSyncedAt: '2026-12-02T10:00:00Z' },
    }

    idbStore.set(FINANCE_DATA_KEY, dDefault)
    idbStore.set(financeDataKey('v-casa'), dShared)
    idbStore.set(syncConfigKey('v-casa'), sharedSync)

    await migrateLocalStorageToEncrypted(localKey, [], ['v-casa'])
    expect(isEncryptedLocalRecord(idbStore.get(FINANCE_DATA_KEY))).toBe(true)
    expect(isEncryptedLocalRecord(idbStore.get(financeDataKey('v-casa')))).toBe(true)
    expect(isEncryptedSyncConfigRecord(idbStore.get(syncConfigKey('v-casa')))).toBe(true)
    expect(JSON.stringify(idbStore.get(financeDataKey('v-casa')))).not.toContain('Bolletta luce condivisa')

    await migrateLocalStorageToPlaintext(localKey, [], ['v-casa'])
    expect(idbStore.get(FINANCE_DATA_KEY)).toEqual(dDefault)
    expect(idbStore.get(financeDataKey('v-casa'))).toEqual(dShared)
    expect(idbStore.get(syncConfigKey('v-casa'))).toEqual(sharedSync)
  })

  it('con una DEK non estraibile su disco usa quella fornita, oppure scarta la configurazione', async () => {
    const localKey = await generateLocalDataKey(false)
    const stored = await generateLocalDataKey(false)
    const config: SyncConfigData = {
      mode: 'account',
      vaultId: 'v-casa',
      keyVersion: 1,
      vaultDek: stored,
      state: { version: 1, base: createDefaultData('it'), lastSyncedAt: '2026-12-02T10:00:00Z' },
    }

    idbStore.set(syncConfigKey('v-casa'), config)
    await migrateLocalStorageToEncrypted(localKey, [], ['v-casa'], () => null)
    expect(idbStore.has(syncConfigKey('v-casa'))).toBe(false)

    idbStore.set(syncConfigKey('v-casa'), config)
    const extractable = await generateLocalDataKey(true)
    await migrateLocalStorageToEncrypted(localKey, [], ['v-casa'], () => extractable)
    expect(isEncryptedSyncConfigRecord(idbStore.get(syncConfigKey('v-casa')))).toBe(true)
  })
})
