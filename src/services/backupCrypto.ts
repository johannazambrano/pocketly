/**
 * Cifratura facoltativa dei backup con una password scelta dall'utente.
 * Password → chiave con PBKDF2-SHA-256, poi AES-256-GCM (cifra e verifica che il file non sia stato alterato).
 * Nulla lascia il dispositivo e la password non viene mai salvata.
 * Servono le API Web Crypto, disponibili solo in un contesto sicuro (HTTPS o localhost).
 */
import { base64ToBytes, bytesToBase64 } from '@/utils/base64'

export const ENCRYPTED_FORMAT = 'pocketly-encrypted-backup'
export const MIN_PASSWORD_LENGTH = 8

const KDF_ITERATIONS = 600_000
// Limiti accettati in lettura: un file costruito ad arte non deve bloccare il dispositivo.
const MIN_ITERATIONS = 100_000
const MAX_ITERATIONS = 5_000_000
const SALT_BYTES = 16
const IV_BYTES = 12
const AAD = new TextEncoder().encode(ENCRYPTED_FORMAT + ':1')

export interface EncryptedBackup {
  format: typeof ENCRYPTED_FORMAT
  version: 1
  kdf: 'PBKDF2-SHA256'
  iterations: number
  salt: string
  iv: string
  /** Contenuto cifrato (base64), con in coda il codice di autenticazione di AES-GCM. */
  data: string
}

export interface EncryptedBackupV2 {
  format: typeof ENCRYPTED_FORMAT
  version: 2
  iv: string
  /** Contenuto cifrato con `vaultDEK` (base64), con in coda il codice di autenticazione AES-GCM. */
  data: string
  compression?: 'gzip'
  keyVersion?: number
}

export type EncryptedSyncPayload = EncryptedBackup | EncryptedBackupV2

/** Password errata oppure file alterato/danneggiato: AES-GCM non permette di distinguere i due casi. */
export class WrongPasswordError extends Error {
  constructor() {
    super('wrong password or corrupted file')
    this.name = 'WrongPasswordError'
  }
}

export class CryptoUnavailableError extends Error {
  constructor() {
    super('Web Crypto not available (secure context required)')
    this.name = 'CryptoUnavailableError'
  }
}

export class EncryptedBackupFormatError extends Error {
  constructor(reason: string) {
    super(`invalid encrypted backup: ${reason}`)
    this.name = 'EncryptedBackupFormatError'
  }
}

export function isCryptoAvailable(): boolean {
  return typeof crypto !== 'undefined' && !!crypto.subtle && typeof crypto.getRandomValues === 'function'
}

export function isEncryptedBackup(raw: unknown): raw is EncryptedBackup {
  return typeof raw === 'object' && raw !== null && (raw as { format?: unknown }).format === ENCRYPTED_FORMAT
}

export function isEncryptedBackupV2(raw: unknown): raw is EncryptedBackupV2 {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    (raw as { format?: unknown }).format === ENCRYPTED_FORMAT &&
    (raw as { version?: unknown }).version === 2
  )
}

async function deriveKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  // NFC: la stessa password digitata su tastiere diverse (accenti composti o scomposti) dà la stessa chiave.
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFC')), 'PBKDF2', false, [
    'deriveKey',
  ])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/**
 * Chiave per cifrare con un sale fisso: la sincronizzazione la calcola una volta per dispositivo e la riusa,
 * invece di ripetere le 600.000 iterazioni a ogni invio.
 */
export interface DerivedKey {
  key: CryptoKey
  salt: string
  iterations: number
}

export async function deriveBackupKey(password: string, salt?: string, iterations = KDF_ITERATIONS): Promise<DerivedKey> {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
  checkIterations(iterations)
  const saltBytes = salt ? decodeSized(salt, SALT_BYTES) : crypto.getRandomValues(new Uint8Array(SALT_BYTES))
  return { key: await deriveKey(password, saltBytes, iterations), salt: bytesToBase64(saltBytes), iterations }
}

/** Cifra con una chiave già calcolata. Il risultato è un normale backup protetto, apribile con la password. */
export async function encryptWithKey(plaintext: string, derived: DerivedKey): Promise<EncryptedBackup> {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: AAD },
    derived.key,
    new TextEncoder().encode(plaintext),
  )
  return {
    format: ENCRYPTED_FORMAT,
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: derived.iterations,
    salt: derived.salt,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipher)),
  }
}

export async function encryptBackup(plaintext: string, password: string): Promise<EncryptedBackup> {
  return encryptWithKey(plaintext, await deriveBackupKey(password))
}

function checkIterations(iterations: number): void {
  if (!Number.isInteger(iterations) || iterations < MIN_ITERATIONS || iterations > MAX_ITERATIONS) {
    throw new EncryptedBackupFormatError('iterations out of range')
  }
}

function decodeSized(text: string, size: number): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = base64ToBytes(text)
  } catch {
    throw new EncryptedBackupFormatError('bad encoding')
  }
  if (bytes.length !== size) throw new EncryptedBackupFormatError('bad sizes')
  return bytes
}

function checkFormat(file: EncryptedBackup): void {
  if (file.version !== 1 || file.kdf !== 'PBKDF2-SHA256') throw new EncryptedBackupFormatError('unsupported version')
  checkIterations(file.iterations)
}

/** Decifra con una chiave già calcolata; la chiave deve essere stata calcolata con lo stesso sale del file. */
export async function decryptWithKey(file: EncryptedBackup, derived: DerivedKey): Promise<string> {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
  checkFormat(file)
  if (file.salt !== derived.salt || file.iterations !== derived.iterations) throw new WrongPasswordError()
  const iv = decodeSized(file.iv, IV_BYTES)
  let data: Uint8Array<ArrayBuffer>
  try {
    data = base64ToBytes(file.data)
  } catch {
    throw new EncryptedBackupFormatError('bad encoding')
  }
  if (data.length < 16) throw new EncryptedBackupFormatError('bad sizes')
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: AAD }, derived.key, data)
    return new TextDecoder().decode(plain)
  } catch {
    throw new WrongPasswordError()
  }
}

export async function decryptBackup(file: EncryptedBackup, password: string): Promise<string> {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
  checkFormat(file)
  // Le dimensioni si controllano prima di calcolare la chiave, che è l'operazione lenta.
  decodeSized(file.salt, SALT_BYTES)
  decodeSized(file.iv, IV_BYTES)
  return decryptWithKey(file, await deriveBackupKey(password, file.salt, file.iterations))
}

function vaultAad(vaultId: string): Uint8Array<ArrayBuffer> {
  if (!vaultId || typeof vaultId !== 'string') {
    throw new EncryptedBackupFormatError('missing vaultId')
  }
  const encoded = new TextEncoder().encode(`pocketly-vault:${vaultId}:v2`)
  const copy = new Uint8Array(encoded.length)
  copy.set(encoded)
  return copy
}

async function runGzipStream(
  bytes: Uint8Array<ArrayBuffer>,
  direction: 'compress' | 'decompress',
): Promise<Uint8Array<ArrayBuffer>> {
  const stream =
    direction === 'compress'
      ? new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))
      : new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  const buf = await new Response(stream).arrayBuffer()
  return new Uint8Array(buf)
}

/**
 * Cifra un payload JSON con la `vaultDEK` dell'archivio (formato v2, AAD legato al `vaultId`,
 * compressione `gzip` opzionale con fallback automatico se `CompressionStream` non è disponibile).
 */
export async function encryptWithVaultDek(
  plaintext: string,
  vaultDek: CryptoKey,
  vaultId: string,
  options?: { keyVersion?: number; compress?: boolean },
): Promise<EncryptedBackupV2> {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
  const encoded = new TextEncoder().encode(plaintext)
  const rawBytes = new Uint8Array(encoded.length)
  rawBytes.set(encoded)

  let payloadBytes = rawBytes
  let compression: 'gzip' | undefined
  if (options?.compress && typeof CompressionStream === 'function') {
    try {
      payloadBytes = await runGzipStream(rawBytes, 'compress')
      compression = 'gzip'
    } catch {
      payloadBytes = rawBytes
      compression = undefined
    }
  }

  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: vaultAad(vaultId) },
    vaultDek,
    payloadBytes,
  )
  const out: EncryptedBackupV2 = {
    format: ENCRYPTED_FORMAT,
    version: 2,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipher)),
  }
  if (compression) out.compression = compression
  if (typeof options?.keyVersion === 'number' && Number.isInteger(options.keyVersion) && options.keyVersion >= 1) {
    out.keyVersion = options.keyVersion
  }
  return out
}

/** Decifra un payload v2 cifrato con `vaultDEK`, verificando `AAD = "pocketly-vault:<vaultId>:v2"`. */
export async function decryptWithVaultDek(
  file: EncryptedBackupV2,
  vaultDek: CryptoKey,
  vaultId: string,
): Promise<string> {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
  if (file.format !== ENCRYPTED_FORMAT || file.version !== 2) {
    throw new EncryptedBackupFormatError('unsupported version')
  }
  if (file.compression !== undefined && file.compression !== 'gzip') {
    throw new EncryptedBackupFormatError('unsupported compression')
  }
  const iv = decodeSized(file.iv, IV_BYTES)
  let data: Uint8Array<ArrayBuffer>
  try {
    data = base64ToBytes(file.data)
  } catch {
    throw new EncryptedBackupFormatError('bad encoding')
  }
  if (data.length < 16) throw new EncryptedBackupFormatError('bad sizes')

  let plainBuf: ArrayBuffer
  try {
    plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: vaultAad(vaultId) },
      vaultDek,
      data,
    )
  } catch {
    throw new WrongPasswordError()
  }

  let plainBytes = new Uint8Array(plainBuf)
  if (file.compression === 'gzip') {
    if (typeof DecompressionStream !== 'function') {
      throw new EncryptedBackupFormatError('gzip decompression unavailable')
    }
    try {
      plainBytes = await runGzipStream(plainBytes, 'decompress')
    } catch {
      throw new EncryptedBackupFormatError('corrupted gzip payload')
    }
  }
  return new TextDecoder().decode(plainBytes)
}
