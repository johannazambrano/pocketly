/**
 * Logica della sincronizzazione, senza interfaccia e senza archivio: riceve il server, la chiave di cifratura
 * e lo stato, e restituisce il nuovo stato. Così si può provare con un server finto.
 *
 * Il server conserva solo dati cifrati con un numero di versione. Questo dispositivo ricorda la "base",
 * cioè l'ultima versione sincronizzata: l'unione a tre vie (base, dati locali, dati del server) dice con
 * certezza cosa è cambiato e dove, comprese le cancellazioni.
 */
import { hasUserData } from '@/domain/backupReminder'
import { deepEqual, mergeFinanceData } from '@/domain/merge'
import {
  decryptWithKey,
  decryptWithVaultDek,
  deriveBackupKey,
  encryptWithKey,
  encryptWithVaultDek,
  isEncryptedBackupV2,
  WrongPasswordError,
  type DerivedKey,
  type EncryptedSyncPayload,
} from '@/services/backupCrypto'
import { parseBackup } from '@/services/migration'
import type { FinanceData } from '@/types/models'
import { clonePlain } from '@/utils/clone'
import type { SyncApi } from './api'
import { vaultKeyRotatedError } from './api'

export interface SyncState {
  /** Ultima versione del server che questo dispositivo conosce. */
  version: number
  /** I dati di quella versione: il punto di partenza comune per l'unione. */
  base: FinanceData
  lastSyncedAt: string
}

/** Un altro dispositivo ha scritto mentre si sceglieva: bisogna ricominciare il collegamento. */
export class SyncConflictError extends Error {
  constructor() {
    super('server changed during setup')
    this.name = 'SyncConflictError'
  }
}

/** Troppi conflitti di fila (altri dispositivi che scrivono di continuo): si riprova più tardi. */
export class SyncBusyError extends Error {
  constructor() {
    super('server keeps changing')
    this.name = 'SyncBusyError'
  }
}

/** Ciclo annullato per cambio archivio o blocco locale mentre era attesa una risposta dal server. */
export class SyncAbortedError extends Error {
  constructor() {
    super('sync aborted due to scope change')
    this.name = 'SyncAbortedError'
  }
}

const MAX_ATTEMPTS = 3

export interface VaultSyncCipher {
  kind: 'vault'
  vaultId: string
  vaultDek: CryptoKey
  keyVersion?: number
  compress?: boolean
}

export type SyncCipher = { kind: 'legacy'; key: DerivedKey } | VaultSyncCipher

const snapshot = (data: FinanceData): FinanceData => clonePlain(data)

async function decodePayload(payload: EncryptedSyncPayload, cipher: SyncCipher): Promise<FinanceData> {
  if (cipher.kind === 'vault') {
    if (!isEncryptedBackupV2(payload)) throw new WrongPasswordError()
    if ((payload.keyVersion ?? 1) > (cipher.keyVersion ?? 1)) throw vaultKeyRotatedError()
    return parseBackup(JSON.parse(await decryptWithVaultDek(payload, cipher.vaultDek, cipher.vaultId)))
  }
  if (isEncryptedBackupV2(payload)) throw new WrongPasswordError()
  return parseBackup(JSON.parse(await decryptWithKey(payload, cipher.key)))
}

function encodePayload(data: FinanceData, cipher: SyncCipher): Promise<EncryptedSyncPayload> {
  const json = JSON.stringify(data)
  if (cipher.kind === 'vault') {
    return encryptWithVaultDek(json, cipher.vaultDek, cipher.vaultId, {
      keyVersion: cipher.keyVersion,
      compress: cipher.compress ?? true,
    })
  }
  return encryptWithKey(json, cipher.key)
}

const stateFor = (version: number, base: FinanceData): SyncState => ({
  version,
  base: snapshot(base),
  lastSyncedAt: new Date().toISOString(),
})

// --- primo collegamento ----------------------------------------------------

export type ConnectResult =
  /** Il server è vuoto: si caricano i dati di questo dispositivo. */
  | { kind: 'empty'; version: number; key: DerivedKey }
  /** Il server ha dati e questo dispositivo no (o sono uguali): si usano quelli del server. */
  | { kind: 'server'; version: number; key: DerivedKey; remote: FinanceData }
  /** Dati da tutte e due le parti: l'utente deve scegliere quali tenere. */
  | { kind: 'choose'; version: number; key: DerivedKey; remote: FinanceData }

/**
 * Controlla chiave del server e password e dice cosa fare. Lancia HttpAuthError con la chiave sbagliata
 * e WrongPasswordError se la password non apre i dati del server.
 */
export async function prepareConnection(api: SyncApi, password: string, local: FinanceData): Promise<ConnectResult> {
  const res = await api.pull(null)
  if (!res.changed) throw new Error('unexpected 304')
  if (!res.payload) return { kind: 'empty', version: res.version, key: await deriveBackupKey(password) }
  if (isEncryptedBackupV2(res.payload)) throw new WrongPasswordError()
  const key = await deriveBackupKey(password, res.payload.salt, res.payload.iterations)
  const remote = await decodePayload(res.payload, { kind: 'legacy', key })
  const kind = hasUserData(local) && !deepEqual(snapshot(local), remote) ? 'choose' : 'server'
  return { kind, version: res.version, key, remote }
}

/** Usa i dati del server: quelli di questo dispositivo vengono sostituiti (lo fa chi chiama, con `remote`). */
export function useServerData(result: { version: number; remote: FinanceData }): SyncState {
  return stateFor(result.version, result.remote)
}

/** Carica i dati di questo dispositivo sul server, sostituendo quelli presenti. */
export async function useDeviceData(api: SyncApi, result: ConnectResult, local: FinanceData): Promise<SyncState> {
  const data = snapshot(local)
  const res = await api.push(result.version, await encodePayload(data, { kind: 'legacy', key: result.key }))
  if (!res.saved) throw new SyncConflictError()
  return stateFor(res.version, data)
}

export type VaultConnectResult =
  | { kind: 'empty'; version: number }
  | { kind: 'server'; version: number; remote: FinanceData }
  | { kind: 'choose'; version: number; remote: FinanceData }

export async function prepareVaultConnection(
  api: SyncApi,
  cipher: VaultSyncCipher,
  local: FinanceData,
): Promise<VaultConnectResult> {
  const res = await api.pull(null)
  if (!res.changed) throw new Error('unexpected 304')
  if (!res.payload) return { kind: 'empty', version: res.version }
  const remote = await decodePayload(res.payload, cipher)
  const kind = hasUserData(local) && !deepEqual(snapshot(local), remote) ? 'choose' : 'server'
  return { kind, version: res.version, remote }
}

export async function useVaultDeviceData(
  api: SyncApi,
  cipher: VaultSyncCipher,
  version: number,
  local: FinanceData,
): Promise<SyncState> {
  const data = snapshot(local)
  const res = await api.push(version, await encodePayload(data, cipher))
  if (!res.saved) throw new SyncConflictError()
  return stateFor(res.version, data)
}

// --- sincronizzazione ordinaria ---------------------------------------------

export interface SyncContext {
  api: SyncApi
  key?: DerivedKey
  cipher?: SyncCipher
  state: SyncState
  /** Dati attuali di questo dispositivo, letti al momento: possono cambiare mentre si aspetta il server. */
  getLocal(): FinanceData
  /** Sostituisce i dati di questo dispositivo con quelli uniti. */
  setLocal(data: FinanceData): void
  /** Controllo opzionale per abortire se nel frattempo è cambiato archivio o sessione. */
  shouldAbort?(): boolean
}

function resolveCipher(ctx: SyncContext): SyncCipher {
  if (ctx.cipher) return ctx.cipher
  if (ctx.key) return { kind: 'legacy', key: ctx.key }
  throw new Error('missing sync cipher or key')
}

/**
 * Un ciclo completo: scarica (se ci sono novità), unisce, invia. In caso di conflitto (un altro dispositivo
 * ha scritto nel frattempo) ricomincia. Restituisce il nuovo stato da salvare.
 */
export async function syncOnce(ctx: SyncContext): Promise<SyncState> {
  const cipher = resolveCipher(ctx)
  // La base passa dallo stesso controllo dei dati locali e del server: salvata da una versione precedente dell'app,
  // le mancano i campi che `parseBackup` aggiunge (es. note e tag delle entrate). Senza, dopo un aggiornamento ogni
  // voce sembrerebbe cambiata su questo dispositivo, e nell'unione vincerebbe sulle modifiche fatte altrove.
  const state = { ...ctx.state, base: parseBackup(snapshot(ctx.state.base)) }
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (ctx.shouldAbort?.()) throw new SyncAbortedError()
    const res = await ctx.api.pull(state.version)
    if (ctx.shouldAbort?.()) throw new SyncAbortedError()
    let toPush: FinanceData
    let baseVersion: number

    if (!res.changed) {
      // Il server non è cambiato: si invia solo se ci sono modifiche locali.
      const local = snapshot(ctx.getLocal())
      if (deepEqual(local, state.base)) return { ...state, lastSyncedAt: new Date().toISOString() }
      toPush = local
      baseVersion = state.version
    } else if (!res.payload) {
      // Server svuotato (es. reinstallato): si ricaricano i dati di questo dispositivo.
      toPush = snapshot(ctx.getLocal())
      baseVersion = res.version
    } else {
      const remote = await decodePayload(res.payload, cipher)
      if (ctx.shouldAbort?.()) throw new SyncAbortedError()
      // Unione e scrittura sono sincrone: una modifica fatta mentre si aspettava il server non va persa.
      const merged = mergeFinanceData(state.base, snapshot(ctx.getLocal()), remote)
      if (!deepEqual(merged, snapshot(ctx.getLocal()))) ctx.setLocal(snapshot(merged))
      if (deepEqual(merged, remote)) return stateFor(res.version, remote)
      toPush = merged
      baseVersion = res.version
    }

    if (ctx.shouldAbort?.()) throw new SyncAbortedError()
    const pushed = await ctx.api.push(baseVersion, await encodePayload(toPush, cipher))
    if (pushed.saved) return stateFor(pushed.version, toPush)
    // Conflitto: al giro successivo si scaricano i dati nuovi e si unisce di nuovo partendo dalla stessa base.
  }
  throw new SyncBusyError()
}
