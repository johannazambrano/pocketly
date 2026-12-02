import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createDefaultData } from '@/domain/defaults'
import { generateLocalDataKey } from './authCrypto'
import {
  clearLocalVaultKey,
  FINANCE_DATA_KEY,
  financeDataKey,
  isEncryptedLocalRecord,
  LocalVaultDecryptError,
  LocalVaultFormatError,
  LocalVaultLockedError,
  setLocalVaultKey,
} from './localVault'
import { NewerFormatError } from './migration'
import { deviceDataStore, migrateDefaultDataToVault, readStoredDataRaw, setActiveStorageVault } from './storage'

const idbStore = new Map<string, unknown>()
vi.mock('idb-keyval', () => ({
  get: vi.fn(async (key: string) => idbStore.get(key)),
  set: vi.fn(async (key: string, value: unknown) => {
    idbStore.set(key, value)
  }),
}))

describe('deviceDataStore + localVault', () => {
  beforeEach(() => {
    clearLocalVaultKey()
    idbStore.clear()
    vi.stubGlobal('localStorage', { getItem: () => null })
  })

  it('legge e scrive in chiaro quando la chiave locale non è impostata', async () => {
    const sample = createDefaultData('it')
    sample.oneTimeExpenses.push({
      id: 'e1',
      name: 'Pranzo in chiaro',
      amount: 1500,
      date: '2026-11-30',
      categoryId: sample.categories[0]!.id,
      paymentMethodId: sample.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })

    await deviceDataStore.save(sample)
    const raw = idbStore.get(FINANCE_DATA_KEY)
    expect(isEncryptedLocalRecord(raw)).toBe(false)
    expect(await deviceDataStore.load()).toEqual(sample)
  })

  it('cifra e decifra automaticamente quando localDataKey è attiva', async () => {
    const key = await generateLocalDataKey(false)
    setLocalVaultKey(key)

    const sample = createDefaultData('it')
    sample.oneTimeExpenses.push({
      id: 'e1',
      name: 'Acquisto segreto ☕',
      amount: 2450,
      date: '2026-11-30',
      categoryId: sample.categories[0]!.id,
      paymentMethodId: sample.paymentMethods[0]!.id,
      notes: 'privato',
      tagIds: [],
    })

    await deviceDataStore.save(sample)
    const raw = idbStore.get(FINANCE_DATA_KEY)
    expect(isEncryptedLocalRecord(raw)).toBe(true)
    expect(JSON.stringify(raw)).not.toContain('Acquisto segreto')
    expect(JSON.stringify(raw)).not.toContain('2450')

    expect(await deviceDataStore.load()).toEqual(sample)
  })

  it('lancia LocalVaultLockedError se trova dati cifrati senza chiave in RAM senza toccare IndexedDB', async () => {
    const key = await generateLocalDataKey(false)
    setLocalVaultKey(key)
    await deviceDataStore.save(createDefaultData('it'))
    const rawBefore = idbStore.get(FINANCE_DATA_KEY)

    clearLocalVaultKey()
    await expect(deviceDataStore.load()).rejects.toBeInstanceOf(LocalVaultLockedError)
    expect(idbStore.get(FINANCE_DATA_KEY)).toBe(rawBefore)
  })

  it('preserva readStoredDataRaw() e non sovrascrive un record cifrato corrotto o illeggibile', async () => {
    const key = await generateLocalDataKey(false)
    setLocalVaultKey(key)
    await deviceDataStore.save(createDefaultData('it'))

    const rawRecord = idbStore.get(FINANCE_DATA_KEY) as { format: string; version: number; iv: string; data: string }
    const corrupted = { ...rawRecord, data: rawRecord.data.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }
    idbStore.set(FINANCE_DATA_KEY, corrupted)

    await expect(deviceDataStore.load()).rejects.toBeInstanceOf(LocalVaultDecryptError)
    expect(await readStoredDataRaw()).toBe(corrupted)
    expect(idbStore.get(FINANCE_DATA_KEY)).toBe(corrupted)

    const badFormat = { ...rawRecord, version: 99 }
    idbStore.set(FINANCE_DATA_KEY, badFormat)
    await expect(deviceDataStore.load()).rejects.toBeInstanceOf(LocalVaultFormatError)
    expect(await readStoredDataRaw()).toBe(badFormat)
  })

  it('propaga NewerFormatError anche quando il record è cifrato con localVault', async () => {
    const key = await generateLocalDataKey(false)
    setLocalVaultKey(key)

    const newerData = { ...createDefaultData('it'), schemaVersion: 99 }
    await deviceDataStore.save(newerData as never)

    await expect(deviceDataStore.load()).rejects.toBeInstanceOf(NewerFormatError)
  })

  it('isola i dati per vaultId e migra finance-data solo verso il vault personale senza inquinare altri vault', async () => {
    setActiveStorageVault(null)
    const key = await generateLocalDataKey(false)
    setLocalVaultKey(key)

    const personalData = createDefaultData('it')
    personalData.oneTimeExpenses.push({
      id: 'p1',
      name: 'Spesa personale',
      amount: 1200,
      date: '2026-12-02',
      categoryId: personalData.categories[0]!.id,
      paymentMethodId: personalData.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    await deviceDataStore.save(personalData)

    expect(await migrateDefaultDataToVault('v-personal-1')).toBe(true)
    expect(await deviceDataStore.load('v-personal-1')).toEqual(personalData)
    expect(await deviceDataStore.load(null)).toEqual(personalData)
    expect(isEncryptedLocalRecord(idbStore.get(financeDataKey('v-personal-1')))).toBe(true)

    // Un nuovo vault condiviso parte pulito (null) senza copiare i dati personali
    expect(await deviceDataStore.load('v-shared-2')).toBeNull()
    const sharedData = createDefaultData('it')
    sharedData.oneTimeExpenses.push({
      id: 's1',
      name: 'Affitto casa',
      amount: 95000,
      date: '2026-12-02',
      categoryId: sharedData.categories[0]!.id,
      paymentMethodId: sharedData.paymentMethods[0]!.id,
      notes: '',
      tagIds: [],
    })
    await deviceDataStore.save(sharedData, 'v-shared-2')
    expect(await deviceDataStore.load('v-shared-2')).toEqual(sharedData)
    expect(await deviceDataStore.load('v-personal-1')).toEqual(personalData)
    setActiveStorageVault(null)
  })
})
