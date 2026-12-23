/**
 * Primitive crittografiche client per il blocco locale e l'autenticazione di Pocketly.
 * Usa esclusivamente la Web Crypto API nativa (PBKDF2-SHA-256, HKDF-SHA-256, AES-256-GCM)
 * e il rilevamento/valutazione WebAuthn PRF, senza dipendenze esterne.
 */
import { base64ToBytes, base64UrlToBytes, bytesToBase64, bytesToBase64Url } from '@/utils/base64'
import { CryptoUnavailableError, isCryptoAvailable } from './backupCrypto'

export { CryptoUnavailableError, isCryptoAvailable }

export const LOCAL_KDF_ITERATIONS = 600_000
export const MIN_KDF_ITERATIONS = 100_000
export const MAX_KDF_ITERATIONS = 5_000_000
export const SALT_BYTES = 16
export const IV_BYTES = 12
export const PRF_SALT_BYTES = 32
/** 32 byte della chiave AES-256 grezza + 16 byte del tag di autenticazione AES-GCM. */
export const WRAPPED_AES256_KEY_BYTES = 48
export const MIN_PIN_LENGTH = 6
export const MAX_PIN_ATTEMPTS = 5
export const MIN_MASTER_PASSWORD_LENGTH = 12
export const USERNAME_REGEX = /^[a-z0-9._-]{3,32}$/

export const HKDF_INFO = {
  localPassphraseWrap: 'pocketly-local-passphrase-wrap-v1',
  localPinWrap: 'pocketly-local-pin-wrap-v1',
  localPrfWrap: 'pocketly-local-prf-wrap-v1',
  authKey: 'pocketly-auth-v1',
  masterEncKey: 'pocketly-enc-v1',
  recoveryWrap: 'pocketly-recovery-wrap-v1',
  vaultSharePrefix: 'pocketly-vault-share-v1:',
} as const

export const WRAP_AAD = {
  passphrase: 'pocketly-local-wrap-v1:passphrase',
  pin: 'pocketly-local-wrap-v1:pin',
  prf: 'pocketly-local-wrap-v1:prf',
} as const

export const ENVELOPE_AAD = {
  privateKeyPrefix: 'pocketly-privkey-v1:',
  vaultDek: 'pocketly-vault-dek-v1',
  recoveryBundle: 'pocketly-recovery-v1',
  vaultShareWrapPrefix: 'pocketly-vault-share-wrap-v1:',
} as const

export type PasswordFeedbackCode = 'tooShort' | 'addVariety' | 'tooRepetitive' | 'commonPattern'

export interface MasterPasswordEvaluation {
  valid: boolean
  minLengthOk: boolean
  score: 0 | 1 | 2 | 3 | 4
  feedback: PasswordFeedbackCode[]
}

export class WeakMasterPasswordError extends Error {
  readonly feedback: PasswordFeedbackCode[]

  constructor(feedback: PasswordFeedbackCode[]) {
    super(`weak master password: ${feedback.join(', ')}`)
    this.name = 'WeakMasterPasswordError'
    this.feedback = feedback
  }
}

export class AuthCryptoFormatError extends Error {
  constructor(reason: string) {
    super(`invalid auth crypto payload: ${reason}`)
    this.name = 'AuthCryptoFormatError'
  }
}

export class AuthUnlockError extends Error {
  constructor(message = 'wrong secret or corrupted key wrapper') {
    super(message)
    this.name = 'AuthUnlockError'
  }
}

export class InvalidPinError extends Error {
  constructor() {
    super(`PIN must contain at least ${MIN_PIN_LENGTH} digits`)
    this.name = 'InvalidPinError'
  }
}

export type WebAuthnPrfUnavailableReason =
  | 'ip-host'
  | 'insecure-context'
  | 'unsupported'
  | 'prf-not-enabled'
  | 'cancelled'

export class WebAuthnPrfUnavailableError extends Error {
  readonly reason: WebAuthnPrfUnavailableReason

  constructor(reason: WebAuthnPrfUnavailableReason, message?: string) {
    super(message ?? `WebAuthn PRF unavailable: ${reason}`)
    this.name = 'WebAuthnPrfUnavailableError'
    this.reason = reason
  }
}

export interface Pbkdf2KeyWrapper {
  version: 1
  kdf: 'PBKDF2-SHA256'
  iterations: number
  salt: string
  iv: string
  wrappedKey: string
}

export interface WebAuthnPrfKeyWrapper {
  version: 1
  credentialId: string
  prfSalt: string
  iv: string
  wrappedKey: string
}

export type WebAuthnPrfEnvironment =
  | { supported: true; rpId: string }
  | { supported: false; reason: 'ip-host' | 'insecure-context' | 'unsupported' }

export interface WebAuthnPrfEnvInput {
  hostname?: string
  isSecureContext?: boolean
  hasWebAuthn?: boolean
  hasCrypto?: boolean
}

export interface WebAuthnPrfRegistration {
  credentialId: string
  prfSalt: Uint8Array<ArrayBuffer>
  prfOutput: Uint8Array<ArrayBuffer> | null
}

const encoder = new TextEncoder()
const PIN_REGEX = new RegExp(`^\\d{${MIN_PIN_LENGTH},}$`)

function utf8(text: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(text)
  const copy = new Uint8Array(encoded.length)
  copy.set(encoded)
  return copy
}

function assertCrypto(): void {
  if (!isCryptoAvailable()) throw new CryptoUnavailableError()
}

function checkIterations(iterations: number): void {
  if (!Number.isInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
    throw new AuthCryptoFormatError('iterations out of range')
  }
}

function decodeBase64Sized(text: string, size: number): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string' || !text) throw new AuthCryptoFormatError('missing base64 value')
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = base64ToBytes(text)
  } catch {
    throw new AuthCryptoFormatError('bad base64 encoding')
  }
  if (bytes.length !== size) throw new AuthCryptoFormatError('unexpected byte length')
  return bytes
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  assertCrypto()
  if (!Number.isInteger(length) || length < 0) {
    throw new AuthCryptoFormatError('invalid random byte length')
  }
  return crypto.getRandomValues(new Uint8Array(length))
}

/**
 * Deriva 256 bit di materiale chiave via PBKDF2-SHA-256 con normalizzazione NFC.
 */
export async function derivePbkdf2Bits(
  secret: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations = LOCAL_KDF_ITERATIONS,
): Promise<Uint8Array<ArrayBuffer>> {
  assertCrypto()
  checkIterations(iterations)
  if (salt.length !== SALT_BYTES) throw new AuthCryptoFormatError('invalid PBKDF2 salt length')
  const baseKey = await crypto.subtle.importKey('raw', utf8(secret.normalize('NFC')), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, baseKey, 256)
  return new Uint8Array(bits)
}

export async function importHkdfKey(ikm: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  assertCrypto()
  return crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey', 'deriveBits'])
}

async function resolveHkdfKey(ikm: CryptoKey | Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return ikm instanceof Uint8Array ? importHkdfKey(ikm) : ikm
}

export async function hkdfDeriveRawBits(
  ikm: CryptoKey | Uint8Array<ArrayBuffer>,
  info: string,
  bitLength = 256,
  salt: Uint8Array<ArrayBuffer> = new Uint8Array(0),
): Promise<Uint8Array<ArrayBuffer>> {
  assertCrypto()
  const baseKey = await resolveHkdfKey(ikm)
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) },
    baseKey,
    bitLength,
  )
  return new Uint8Array(bits)
}

export async function hkdfDeriveAesKey(
  ikm: CryptoKey | Uint8Array<ArrayBuffer>,
  info: string,
  usages: KeyUsage[] = ['encrypt', 'decrypt'],
  extractable = false,
  salt: Uint8Array<ArrayBuffer> = new Uint8Array(0),
): Promise<CryptoKey> {
  assertCrypto()
  const baseKey = await resolveHkdfKey(ikm)
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    extractable,
    usages,
  )
}

export async function generateLocalDataKey(extractable = true): Promise<CryptoKey> {
  assertCrypto()
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt'])
}

export async function importLocalDataKey(raw: Uint8Array<ArrayBuffer>, extractable = false): Promise<CryptoKey> {
  assertCrypto()
  if (raw.length !== 32) throw new AuthCryptoFormatError('localDataKey must be 32 bytes')
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt'])
}

/** Restituisce una copia non estraibile della chiave dati locale da mantenere in RAM dopo il setup. */
export async function toNonExtractableLocalDataKey(key: CryptoKey): Promise<CryptoKey> {
  assertCrypto()
  if (!key.extractable) return key
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key))
  try {
    return await importLocalDataKey(raw, false)
  } finally {
    raw.fill(0)
  }
}

async function wrapAesKey(
  dataKey: CryptoKey,
  kek: CryptoKey,
  aad: string,
): Promise<{ iv: string; wrappedKey: string }> {
  const iv = randomBytes(IV_BYTES)
  const wrapped = await crypto.subtle.wrapKey('raw', dataKey, kek, {
    name: 'AES-GCM',
    iv,
    additionalData: utf8(aad),
  })
  return {
    iv: bytesToBase64(iv),
    wrappedKey: bytesToBase64(new Uint8Array(wrapped)),
  }
}

async function unwrapAesKey(
  wrappedKeyBase64: string,
  ivBase64: string,
  kek: CryptoKey,
  aad: string,
  extractable = false,
): Promise<CryptoKey> {
  const iv = decodeBase64Sized(ivBase64, IV_BYTES)
  const wrappedBytes = decodeBase64Sized(wrappedKeyBase64, WRAPPED_AES256_KEY_BYTES)
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      wrappedBytes,
      kek,
      { name: 'AES-GCM', iv, additionalData: utf8(aad) },
      { name: 'AES-GCM', length: 256 },
      extractable,
      ['encrypt', 'decrypt'],
    )
  } catch {
    throw new AuthUnlockError()
  }
}

function validatePbkdf2WrapperFormat(wrapper: unknown): {
  iterations: number
  salt: Uint8Array<ArrayBuffer>
  iv: string
  wrappedKey: string
} {
  if (typeof wrapper !== 'object' || wrapper === null) throw new AuthCryptoFormatError('wrapper not an object')
  const candidate = wrapper as Partial<Pbkdf2KeyWrapper>
  if (candidate.version !== 1 || candidate.kdf !== 'PBKDF2-SHA256') {
    throw new AuthCryptoFormatError('unsupported wrapper version or kdf')
  }
  if (typeof candidate.iterations !== 'number') throw new AuthCryptoFormatError('missing iterations')
  checkIterations(candidate.iterations)
  if (typeof candidate.salt !== 'string') throw new AuthCryptoFormatError('missing salt')
  const salt = decodeBase64Sized(candidate.salt, SALT_BYTES)
  if (typeof candidate.iv !== 'string') throw new AuthCryptoFormatError('missing iv')
  decodeBase64Sized(candidate.iv, IV_BYTES)
  if (typeof candidate.wrappedKey !== 'string') throw new AuthCryptoFormatError('missing wrappedKey')
  decodeBase64Sized(candidate.wrappedKey, WRAPPED_AES256_KEY_BYTES)
  return {
    iterations: candidate.iterations,
    salt,
    iv: candidate.iv,
    wrappedKey: candidate.wrappedKey,
  }
}

export async function wrapKeyWithPassphrase(
  dataKey: CryptoKey,
  passphrase: string,
  options?: { iterations?: number },
): Promise<Pbkdf2KeyWrapper> {
  assertCrypto()
  if (!passphrase) throw new AuthCryptoFormatError('passphrase cannot be empty')
  const iterations = options?.iterations ?? LOCAL_KDF_ITERATIONS
  checkIterations(iterations)
  const salt = randomBytes(SALT_BYTES)
  const ikm = await derivePbkdf2Bits(passphrase, salt, iterations)
  try {
    const kek = await hkdfDeriveAesKey(ikm, HKDF_INFO.localPassphraseWrap, ['wrapKey', 'unwrapKey'], false)
    const wrapped = await wrapAesKey(dataKey, kek, WRAP_AAD.passphrase)
    return {
      version: 1,
      kdf: 'PBKDF2-SHA256',
      iterations,
      salt: bytesToBase64(salt),
      iv: wrapped.iv,
      wrappedKey: wrapped.wrappedKey,
    }
  } finally {
    ikm.fill(0)
  }
}

export async function unwrapKeyWithPassphrase(
  wrapper: Pbkdf2KeyWrapper,
  passphrase: string,
  options?: { extractable?: boolean },
): Promise<CryptoKey> {
  assertCrypto()
  const validated = validatePbkdf2WrapperFormat(wrapper)
  if (!passphrase) throw new AuthUnlockError()
  const ikm = await derivePbkdf2Bits(passphrase, validated.salt, validated.iterations)
  try {
    const kek = await hkdfDeriveAesKey(ikm, HKDF_INFO.localPassphraseWrap, ['wrapKey', 'unwrapKey'], false)
    return await unwrapAesKey(
      validated.wrappedKey,
      validated.iv,
      kek,
      WRAP_AAD.passphrase,
      options?.extractable ?? false,
    )
  } finally {
    ikm.fill(0)
  }
}

export function isValidPin(pin: string): boolean {
  return typeof pin === 'string' && PIN_REGEX.test(pin)
}

export async function wrapKeyWithPin(
  dataKey: CryptoKey,
  pin: string,
  options?: { iterations?: number },
): Promise<Pbkdf2KeyWrapper> {
  assertCrypto()
  if (!isValidPin(pin)) throw new InvalidPinError()
  const iterations = options?.iterations ?? LOCAL_KDF_ITERATIONS
  checkIterations(iterations)
  const salt = randomBytes(SALT_BYTES)
  const ikm = await derivePbkdf2Bits(pin, salt, iterations)
  try {
    const kek = await hkdfDeriveAesKey(ikm, HKDF_INFO.localPinWrap, ['wrapKey', 'unwrapKey'], false)
    const wrapped = await wrapAesKey(dataKey, kek, WRAP_AAD.pin)
    return {
      version: 1,
      kdf: 'PBKDF2-SHA256',
      iterations,
      salt: bytesToBase64(salt),
      iv: wrapped.iv,
      wrappedKey: wrapped.wrappedKey,
    }
  } finally {
    ikm.fill(0)
  }
}

export async function unwrapKeyWithPin(
  wrapper: Pbkdf2KeyWrapper,
  pin: string,
  options?: { extractable?: boolean },
): Promise<CryptoKey> {
  assertCrypto()
  if (!isValidPin(pin)) throw new InvalidPinError()
  const validated = validatePbkdf2WrapperFormat(wrapper)
  const ikm = await derivePbkdf2Bits(pin, validated.salt, validated.iterations)
  try {
    const kek = await hkdfDeriveAesKey(ikm, HKDF_INFO.localPinWrap, ['wrapKey', 'unwrapKey'], false)
    return await unwrapAesKey(
      validated.wrappedKey,
      validated.iv,
      kek,
      WRAP_AAD.pin,
      options?.extractable ?? false,
    )
  } finally {
    ikm.fill(0)
  }
}

// --- Rilevazione host IPv4/IPv6 e WebAuthn PRF ----------------------------

function isIpv4(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)
  if (!match) return false
  return match.slice(1, 5).every((part) => {
    const n = Number(part)
    return n >= 0 && n <= 255
  })
}

function isIpv6(value: string): boolean {
  let host = value
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const zoneIndex = host.indexOf('%')
  if (zoneIndex >= 0) {
    if (zoneIndex === host.length - 1) return false
    host = host.slice(0, zoneIndex)
  }
  if (!host.includes(':')) return false
  const doubleColonParts = host.split('::')
  if (doubleColonParts.length > 2) return false
  const [leftRaw, rightRaw] = doubleColonParts
  const leftGroups = leftRaw ? leftRaw.split(':') : []
  const rightGroups = rightRaw ? rightRaw.split(':') : []
  if (leftGroups.some((g) => g.length === 0) || rightGroups.some((g) => g.length === 0)) return false

  let ipv4Tail = false
  if (rightGroups.length > 0 && rightGroups[rightGroups.length - 1]!.includes('.')) {
    const tail = rightGroups.pop()!
    if (!isIpv4(tail)) return false
    ipv4Tail = true
  } else if (doubleColonParts.length === 1 && leftGroups.length > 0 && leftGroups[leftGroups.length - 1]!.includes('.')) {
    const tail = leftGroups.pop()!
    if (!isIpv4(tail)) return false
    ipv4Tail = true
  }

  const allHexGroups = [...leftGroups, ...rightGroups]
  if (allHexGroups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return false
  const totalGroups = allHexGroups.length + (ipv4Tail ? 2 : 0)
  return doubleColonParts.length === 2 ? totalGroups < 8 : totalGroups === 8
}

/**
 * Riconosce un hostname IPv4 o IPv6 (anche con parentesi quadre `[...]`).
 * La specifica WebAuthn vieta indirizzi IP nudi come `rpId`: questo check permette
 * al client di degradare in anticipo con un messaggio chiaro senza sollevare `SecurityError`.
 */
export function isIpHostname(hostname: string): boolean {
  const normalized = hostname.trim()
  if (!normalized) return false
  return isIpv4(normalized) || isIpv6(normalized)
}

export function checkWebAuthnPrfEnvironment(env?: WebAuthnPrfEnvInput): WebAuthnPrfEnvironment {
  const secure =
    env?.isSecureContext ?? (typeof globalThis.isSecureContext === 'boolean' ? globalThis.isSecureContext : false)
  if (!secure) return { supported: false, reason: 'insecure-context' }

  const hostname = (env?.hostname ?? globalThis.location?.hostname ?? '').trim()
  if (!hostname) return { supported: false, reason: 'unsupported' }
  if (isIpHostname(hostname)) return { supported: false, reason: 'ip-host' }

  const hasWebAuthn =
    env?.hasWebAuthn ??
    (typeof PublicKeyCredential !== 'undefined' &&
      !!globalThis.navigator?.credentials?.create &&
      !!globalThis.navigator?.credentials?.get)
  const hasCrypto = env?.hasCrypto ?? isCryptoAvailable()
  if (!hasWebAuthn || !hasCrypto) return { supported: false, reason: 'unsupported' }

  return { supported: true, rpId: hostname }
}

export async function isPlatformAuthenticatorAvailable(env?: WebAuthnPrfEnvInput): Promise<boolean> {
  const status = checkWebAuthnPrfEnvironment(env)
  if (!status.supported) return false
  try {
    return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()
  } catch {
    return false
  }
}

export async function wrapKeyWithPrfOutput(
  dataKey: CryptoKey,
  prfOutput: Uint8Array<ArrayBuffer>,
  credentialId: string,
  prfSalt: Uint8Array<ArrayBuffer>,
): Promise<WebAuthnPrfKeyWrapper> {
  assertCrypto()
  if (!credentialId) throw new AuthCryptoFormatError('missing WebAuthn credentialId')
  if (prfSalt.length !== PRF_SALT_BYTES) throw new AuthCryptoFormatError('invalid PRF salt length')
  if (prfOutput.length !== 32) throw new AuthCryptoFormatError('invalid PRF output length')
  const kek = await hkdfDeriveAesKey(prfOutput, HKDF_INFO.localPrfWrap, ['wrapKey', 'unwrapKey'], false)
  const wrapped = await wrapAesKey(dataKey, kek, WRAP_AAD.prf)
  return {
    version: 1,
    credentialId,
    prfSalt: bytesToBase64(prfSalt),
    iv: wrapped.iv,
    wrappedKey: wrapped.wrappedKey,
  }
}

export async function unwrapKeyWithPrfOutput(
  wrapper: WebAuthnPrfKeyWrapper,
  prfOutput: Uint8Array<ArrayBuffer>,
  options?: { extractable?: boolean },
): Promise<CryptoKey> {
  assertCrypto()
  if (typeof wrapper !== 'object' || wrapper === null || wrapper.version !== 1) {
    throw new AuthCryptoFormatError('unsupported WebAuthn PRF wrapper')
  }
  if (!wrapper.credentialId) throw new AuthCryptoFormatError('missing credentialId')
  decodeBase64Sized(wrapper.prfSalt, PRF_SALT_BYTES)
  decodeBase64Sized(wrapper.iv, IV_BYTES)
  decodeBase64Sized(wrapper.wrappedKey, WRAPPED_AES256_KEY_BYTES)
  if (prfOutput.length !== 32) throw new AuthCryptoFormatError('invalid PRF output length')

  const kek = await hkdfDeriveAesKey(prfOutput, HKDF_INFO.localPrfWrap, ['wrapKey', 'unwrapKey'], false)
  return unwrapAesKey(wrapper.wrappedKey, wrapper.iv, kek, WRAP_AAD.prf, options?.extractable ?? false)
}

function bufferSourceToBytes(source: BufferSource): Uint8Array<ArrayBuffer> {
  if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0))
  const copy = new Uint8Array(source.byteLength)
  copy.set(new Uint8Array(source.buffer, source.byteOffset, source.byteLength))
  return copy
}

function mapWebAuthnError(err: unknown): WebAuthnPrfUnavailableError {
  if (err instanceof WebAuthnPrfUnavailableError) return err
  const name = err instanceof Error ? err.name : ''
  if (name === 'NotAllowedError' || name === 'AbortError') {
    return new WebAuthnPrfUnavailableError('cancelled', 'WebAuthn operation cancelled or timed out')
  }
  if (name === 'SecurityError') {
    return new WebAuthnPrfUnavailableError('ip-host', 'WebAuthn rejected current host')
  }
  return new WebAuthnPrfUnavailableError('unsupported', err instanceof Error ? err.message : undefined)
}

export async function registerWebAuthnPrf(options?: {
  rpName?: string
  userName?: string
  userDisplayName?: string
  prfSalt?: Uint8Array<ArrayBuffer>
  credentials?: Pick<CredentialsContainer, 'create'>
  env?: WebAuthnPrfEnvInput
}): Promise<WebAuthnPrfRegistration> {
  const envStatus = checkWebAuthnPrfEnvironment(options?.env)
  if (!envStatus.supported) throw new WebAuthnPrfUnavailableError(envStatus.reason)

  const credentials = options?.credentials ?? globalThis.navigator?.credentials
  if (!credentials?.create) throw new WebAuthnPrfUnavailableError('unsupported')

  const prfSalt = options?.prfSalt ?? randomBytes(PRF_SALT_BYTES)
  if (prfSalt.length !== PRF_SALT_BYTES) throw new AuthCryptoFormatError('invalid PRF salt length')

  let cred: Credential | null
  try {
    cred = await credentials.create({
      publicKey: {
        challenge: randomBytes(32),
        rp: {
          id: envStatus.rpId,
          name: options?.rpName ?? 'Pocketly',
        },
        user: {
          id: randomBytes(16),
          name: options?.userName ?? 'pocketly-local',
          displayName: options?.userDisplayName ?? 'Pocketly',
        },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: {
          authenticatorAttachment: 'platform',
          residentKey: 'preferred',
          userVerification: 'required',
        },
        timeout: 60_000,
        extensions: {
          prf: { eval: { first: prfSalt } },
        },
      },
    })
  } catch (err) {
    throw mapWebAuthnError(err)
  }

  if (!cred || !('rawId' in cred) || !('getClientExtensionResults' in cred)) {
    throw new WebAuthnPrfUnavailableError('unsupported')
  }
  const pkCred = cred as PublicKeyCredential
  const prfExt = pkCred.getClientExtensionResults()?.prf
  if (prfExt?.enabled !== true) {
    throw new WebAuthnPrfUnavailableError('prf-not-enabled', 'authenticator does not support WebAuthn PRF')
  }

  const rawFirst = prfExt.results?.first
  const prfOutput = rawFirst ? bufferSourceToBytes(rawFirst) : null
  if (prfOutput && prfOutput.length !== 32) {
    throw new WebAuthnPrfUnavailableError('prf-not-enabled', 'unexpected WebAuthn PRF output length')
  }

  return {
    credentialId: bytesToBase64Url(bufferSourceToBytes(pkCred.rawId)),
    prfSalt,
    prfOutput,
  }
}

export async function evaluateWebAuthnPrf(
  credentialId: string,
  prfSalt: Uint8Array<ArrayBuffer>,
  options?: {
    credentials?: Pick<CredentialsContainer, 'get'>
    env?: WebAuthnPrfEnvInput
  },
): Promise<Uint8Array<ArrayBuffer>> {
  const envStatus = checkWebAuthnPrfEnvironment(options?.env)
  if (!envStatus.supported) throw new WebAuthnPrfUnavailableError(envStatus.reason)
  if (!credentialId) throw new AuthCryptoFormatError('missing credentialId')
  if (prfSalt.length !== PRF_SALT_BYTES) throw new AuthCryptoFormatError('invalid PRF salt length')

  const credentials = options?.credentials ?? globalThis.navigator?.credentials
  if (!credentials?.get) throw new WebAuthnPrfUnavailableError('unsupported')

  let credIdBytes: Uint8Array<ArrayBuffer>
  try {
    credIdBytes = base64UrlToBytes(credentialId)
  } catch {
    throw new AuthCryptoFormatError('bad credentialId base64url')
  }

  let assertion: Credential | null
  try {
    assertion = await credentials.get({
      publicKey: {
        challenge: randomBytes(32),
        rpId: envStatus.rpId,
        allowCredentials: [{ id: credIdBytes, type: 'public-key' }],
        userVerification: 'required',
        timeout: 60_000,
        extensions: {
          prf: { eval: { first: prfSalt } },
        },
      },
    })
  } catch (err) {
    throw mapWebAuthnError(err)
  }

  if (!assertion || !('getClientExtensionResults' in assertion)) {
    throw new WebAuthnPrfUnavailableError('unsupported')
  }
  const pkAssertion = assertion as PublicKeyCredential
  const first = pkAssertion.getClientExtensionResults()?.prf?.results?.first
  if (!first) {
    throw new WebAuthnPrfUnavailableError('prf-not-enabled', 'WebAuthn assertion did not return PRF output')
  }
  const output = bufferSourceToBytes(first)
  if (output.length !== 32) {
    throw new WebAuthnPrfUnavailableError('prf-not-enabled', 'unexpected WebAuthn PRF output length')
  }
  return output
}

/**
 * Registra una credenziale WebAuthn PRF e restituisce il wrapper cifrato di `dataKey`.
 * Se la creazione non restituisce subito `results.first`, esegue subito `evaluateWebAuthnPrf`.
 */
export async function createWebAuthnPrfWrapper(
  dataKey: CryptoKey,
  options?: {
    rpName?: string
    userName?: string
    userDisplayName?: string
    credentials?: Pick<CredentialsContainer, 'create' | 'get'>
    env?: WebAuthnPrfEnvInput
  },
): Promise<WebAuthnPrfKeyWrapper> {
  const reg = await registerWebAuthnPrf(options)
  const prfOutput = reg.prfOutput ?? (await evaluateWebAuthnPrf(reg.credentialId, reg.prfSalt, options))
  try {
    return await wrapKeyWithPrfOutput(dataKey, prfOutput, reg.credentialId, reg.prfSalt)
  } finally {
    prfOutput.fill(0)
  }
}

// ============================================================================
// Livello B — Account Zero-Knowledge (Envelope Encryption, Master Password, Recovery Key)
// ============================================================================

/** Normalizza e valida lo username esattamente come il backend (`server/auth.py`). */
export function normalizeUsername(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  return USERNAME_REGEX.test(normalized) ? normalized : null
}

const COMMON_WEAK_PATTERNS = ['012345', '123456', '234567', '345678', '456789', 'abcdef', 'qwerty', 'password', 'pocketly']

/**
 * Valuta robustezza e pavimento minimo (12 caratteri NFC) della Master Password
 * per registrazione, cambio password e recupero account (`PKT-14` punto 4).
 */
export function evaluateMasterPasswordStrength(password: string): MasterPasswordEvaluation {
  const nfc = password.normalize('NFC')
  const chars = [...nfc]
  const len = chars.length
  const minLengthOk = len >= MIN_MASTER_PASSWORD_LENGTH
  const uniqueChars = new Set(chars).size
  const lower = nfc.toLowerCase()

  const hasLower = /[a-z\u00e0-\u00f6\u00f8-\u00ff]/.test(nfc)
  const hasUpper = /[A-Z\u00c0-\u00d6\u00d8-\u00de]/.test(nfc)
  const hasDigit = /\d/.test(nfc)
  const hasSymbol = /[^a-zA-Z0-9\u00c0-\u00ff\s]/.test(nfc) || /\s/.test(nfc)
  const classes = [hasLower, hasUpper, hasDigit, hasSymbol].filter(Boolean).length

  const tooRepetitive = len > 0 && (uniqueChars < Math.min(5, Math.max(3, Math.ceil(len / 4))) || /^(.)\1+$/.test(nfc))
  const commonPattern = COMMON_WEAK_PATTERNS.some((pat) => lower.includes(pat))

  const feedback: PasswordFeedbackCode[] = []
  if (!minLengthOk) feedback.push('tooShort')
  if (tooRepetitive) feedback.push('tooRepetitive')
  if (commonPattern) feedback.push('commonPattern')

  let rawScore = 0
  if (minLengthOk) rawScore += 1
  if (len >= 16) rawScore += 1
  if (classes >= 2) rawScore += 1
  if (classes >= 3 || (len >= 20 && uniqueChars >= 8)) rawScore += 1
  if (tooRepetitive || commonPattern) rawScore = Math.min(rawScore, 1)

  const hasEnoughVariety = classes >= 2 || (len >= 16 && uniqueChars >= 6)
  if (minLengthOk && !tooRepetitive && !commonPattern && !hasEnoughVariety) {
    feedback.push('addVariety')
    rawScore = Math.min(rawScore, 1)
  }

  const score = Math.max(0, Math.min(4, rawScore)) as 0 | 1 | 2 | 3 | 4
  const valid = minLengthOk && !tooRepetitive && !commonPattern && score >= 2

  return { valid, minLengthOk, score, feedback }
}

export function assertValidMasterPassword(password: string): void {
  const evaluation = evaluateMasterPasswordStrength(password)
  if (!evaluation.valid) throw new WeakMasterPasswordError(evaluation.feedback)
}

export interface DerivedAccountKeys {
  /** Chiave di autenticazione (32 byte in base64), inviata al server via HTTPS. */
  authKey: string
  /** Chiave AES-256-GCM non estraibile per cifrare chiave privata e `vaultDEK`: non lascia mai il dispositivo. */
  masterEncKey: CryptoKey
  salt: string
  iterations: number
}

/**
 * Deriva da Master Password (NFC) due chiavi crittograficamente indipendenti via PBKDF2 -> HKDF:
 * `authKey` (dominio `pocketly-auth-v1`) e `masterEncKey` non estraibile (dominio `pocketly-enc-v1`).
 */
export async function deriveAccountKeys(
  masterPassword: string,
  salt?: string,
  iterations = LOCAL_KDF_ITERATIONS,
): Promise<DerivedAccountKeys> {
  assertCrypto()
  checkIterations(iterations)
  const saltBytes = salt ? decodeBase64Sized(salt, SALT_BYTES) : randomBytes(SALT_BYTES)
  const ikm = await derivePbkdf2Bits(masterPassword, saltBytes, iterations)
  let authKeyBytes: Uint8Array<ArrayBuffer> | null = null
  try {
    const hkdfKey = await importHkdfKey(ikm)
    authKeyBytes = await hkdfDeriveRawBits(hkdfKey, HKDF_INFO.authKey, 256)
    const masterEncKey = await hkdfDeriveAesKey(
      hkdfKey,
      HKDF_INFO.masterEncKey,
      ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
      false,
    )
    return {
      authKey: bytesToBase64(authKeyBytes),
      masterEncKey,
      salt: bytesToBase64(saltBytes),
      iterations,
    }
  } finally {
    ikm.fill(0)
    authKeyBytes?.fill(0)
  }
}

interface SerializedAesEnvelope {
  v: 1
  iv: string
  data: string
}

async function sealEnvelope(plaintext: Uint8Array<ArrayBuffer>, key: CryptoKey, aad: string): Promise<string> {
  assertCrypto()
  const iv = randomBytes(IV_BYTES)
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, plaintext)
  const envelope: SerializedAesEnvelope = {
    v: 1,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipher)),
  }
  return JSON.stringify(envelope)
}

function parseEnvelope(serialized: string): { iv: Uint8Array<ArrayBuffer>; data: Uint8Array<ArrayBuffer> } {
  if (typeof serialized !== 'string' || !serialized) throw new AuthCryptoFormatError('empty envelope')
  let parsed: unknown
  try {
    parsed = JSON.parse(serialized)
  } catch {
    throw new AuthCryptoFormatError('envelope is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null) throw new AuthCryptoFormatError('envelope must be an object')
  const candidate = parsed as Partial<SerializedAesEnvelope>
  if (candidate.v !== 1 || typeof candidate.iv !== 'string' || typeof candidate.data !== 'string') {
    throw new AuthCryptoFormatError('invalid envelope fields')
  }
  const iv = decodeBase64Sized(candidate.iv, IV_BYTES)
  let data: Uint8Array<ArrayBuffer>
  try {
    data = base64ToBytes(candidate.data)
  } catch {
    throw new AuthCryptoFormatError('bad envelope ciphertext base64')
  }
  if (data.length < 16) throw new AuthCryptoFormatError('envelope ciphertext too short')
  return { iv, data }
}

async function openEnvelope(serialized: string, key: CryptoKey, aad: string): Promise<Uint8Array<ArrayBuffer>> {
  assertCrypto()
  const { iv, data } = parseEnvelope(serialized)
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, data)
    return new Uint8Array(plain)
  } catch {
    throw new AuthUnlockError()
  }
}

function privateKeyAad(username: string): string {
  const norm = normalizeUsername(username)
  if (!norm) throw new AuthCryptoFormatError('invalid username for private key AAD')
  return `${ENVELOPE_AAD.privateKeyPrefix}${norm}`
}

export async function generateUserEcdhKeyPair(): Promise<{
  publicKey: string
  privateKeyPkcs8: Uint8Array<ArrayBuffer>
}> {
  assertCrypto()
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const [spki, pkcs8] = await Promise.all([
    crypto.subtle.exportKey('spki', pair.publicKey),
    crypto.subtle.exportKey('pkcs8', pair.privateKey),
  ])
  return {
    publicKey: bytesToBase64(new Uint8Array(spki)),
    privateKeyPkcs8: new Uint8Array(pkcs8),
  }
}

export async function encryptUserPrivateKey(
  privateKeyPkcs8: Uint8Array<ArrayBuffer>,
  masterEncKey: CryptoKey,
  username: string,
): Promise<string> {
  if (!(privateKeyPkcs8 instanceof Uint8Array) || privateKeyPkcs8.length === 0) {
    throw new AuthCryptoFormatError('private key cannot be empty')
  }
  return sealEnvelope(privateKeyPkcs8, masterEncKey, privateKeyAad(username))
}

export async function decryptUserPrivateKey(
  encryptedPrivateKey: string,
  masterEncKey: CryptoKey,
  username: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return openEnvelope(encryptedPrivateKey, masterEncKey, privateKeyAad(username))
}

export async function importUserPrivateKey(
  privateKeyPkcs8: Uint8Array<ArrayBuffer>,
  extractable = false,
): Promise<CryptoKey> {
  assertCrypto()
  return crypto.subtle.importKey('pkcs8', privateKeyPkcs8, { name: 'ECDH', namedCurve: 'P-256' }, extractable, [
    'deriveBits',
  ])
}

export async function importUserPublicKey(publicKeySpki: string): Promise<CryptoKey> {
  assertCrypto()
  let bytes: Uint8Array<ArrayBuffer>
  try {
    bytes = base64ToBytes(publicKeySpki)
  } catch {
    throw new AuthCryptoFormatError('invalid publicKey base64')
  }
  return crypto.subtle.importKey('spki', bytes, { name: 'ECDH', namedCurve: 'P-256' }, true, [])
}

export async function generateVaultDek(extractable = true): Promise<CryptoKey> {
  return generateLocalDataKey(extractable)
}

export async function exportVaultDekRaw(vaultDek: CryptoKey): Promise<string> {
  assertCrypto()
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', vaultDek))
  try {
    if (raw.length !== 32) throw new AuthCryptoFormatError('vaultDEK must be 32 bytes')
    return bytesToBase64(raw)
  } finally {
    raw.fill(0)
  }
}

export async function importVaultDekRaw(rawBase64: string, extractable = false): Promise<CryptoKey> {
  const raw = decodeBase64Sized(rawBase64, 32)
  try {
    return await importLocalDataKey(raw, extractable)
  } finally {
    raw.fill(0)
  }
}

export async function wrapVaultDek(vaultDek: CryptoKey, masterEncKey: CryptoKey): Promise<string> {
  assertCrypto()
  const { iv, wrappedKey } = await wrapAesKey(vaultDek, masterEncKey, ENVELOPE_AAD.vaultDek)
  const envelope: SerializedAesEnvelope = { v: 1, iv, data: wrappedKey }
  return JSON.stringify(envelope)
}

export async function unwrapVaultDek(
  wrappedDek: string,
  masterEncKey: CryptoKey,
  options?: { extractable?: boolean },
): Promise<CryptoKey> {
  assertCrypto()
  const { iv, data } = parseEnvelope(wrappedDek)
  if (data.length !== WRAPPED_AES256_KEY_BYTES) {
    throw new AuthCryptoFormatError('unexpected wrapped vaultDEK byte length')
  }
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      data,
      masterEncKey,
      { name: 'AES-GCM', iv, additionalData: utf8(ENVELOPE_AAD.vaultDek) },
      { name: 'AES-GCM', length: 256 },
      options?.extractable ?? false,
      ['encrypt', 'decrypt'],
    )
  } catch {
    throw new AuthUnlockError()
  }
}

// --- Recovery Key (256-bit Base32 PKLY-XXXX-...) ----------------------------

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const RECOVERY_KEY_PREFIX = 'PKLY'
const RECOVERY_KEY_BYTES = 32
const RECOVERY_KEY_BASE32_LEN = 52

function encodeBase32NoPad(bytes: Uint8Array<ArrayBuffer>): string {
  let bits = 0
  let value = 0
  let out = ''
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i]!
    bits += 8
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]!
      bits -= 5
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31]!
  }
  return out
}

function decodeBase32NoPad(encoded: string, expectedBytes: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(expectedBytes)
  let bits = 0
  let value = 0
  let index = 0
  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded[i]!
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx === -1) throw new AuthCryptoFormatError('invalid recovery key character')
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      if (index >= expectedBytes) throw new AuthCryptoFormatError('recovery key overflow')
      out[index++] = (value >>> (bits - 8)) & 0xff
      bits -= 8
    }
  }
  if (index !== expectedBytes) throw new AuthCryptoFormatError('recovery key length mismatch')
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) {
    throw new AuthCryptoFormatError('invalid recovery key padding bits')
  }
  return out
}

export function formatRecoveryKey(bytes: Uint8Array<ArrayBuffer>): string {
  if (bytes.length !== RECOVERY_KEY_BYTES) {
    throw new AuthCryptoFormatError('recovery key must be 32 bytes')
  }
  const encoded = encodeBase32NoPad(bytes)
  const groups: string[] = [RECOVERY_KEY_PREFIX]
  for (let i = 0; i < encoded.length; i += 4) {
    groups.push(encoded.slice(i, i + 4))
  }
  return groups.join('-')
}

export function generateRecoveryKey(): string {
  const bytes = randomBytes(RECOVERY_KEY_BYTES)
  try {
    return formatRecoveryKey(bytes)
  } finally {
    bytes.fill(0)
  }
}

export function parseRecoveryKey(input: string): Uint8Array<ArrayBuffer> {
  if (typeof input !== 'string') throw new AuthCryptoFormatError('recovery key must be a string')
  const cleaned = input.trim().toUpperCase().replace(/[\s-]+/g, '')
  if (!cleaned.startsWith(RECOVERY_KEY_PREFIX)) {
    throw new AuthCryptoFormatError('missing PKLY prefix in recovery key')
  }
  const body = cleaned.slice(RECOVERY_KEY_PREFIX.length)
  if (body.length !== RECOVERY_KEY_BASE32_LEN) {
    throw new AuthCryptoFormatError('unexpected recovery key length')
  }
  return decodeBase32NoPad(body, RECOVERY_KEY_BYTES)
}

export async function deriveRecoveryWrapKey(recoveryKeyBytes: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (recoveryKeyBytes.length !== RECOVERY_KEY_BYTES) {
    throw new AuthCryptoFormatError('recovery key must be 32 bytes')
  }
  return hkdfDeriveAesKey(recoveryKeyBytes, HKDF_INFO.recoveryWrap, ['encrypt', 'decrypt'], false)
}

interface RecoveryBundlePayload {
  v: 1
  privateKeyPkcs8: string
  personalVaultDek: string
}

export async function encryptRecoveryBundle(
  bundle: { privateKeyPkcs8: Uint8Array<ArrayBuffer> | string; personalVaultDek: CryptoKey | string },
  recoveryKey: string,
): Promise<string> {
  assertCrypto()
  const rkBytes = parseRecoveryKey(recoveryKey)
  try {
    const wrapKey = await deriveRecoveryWrapKey(rkBytes)
    const privateKeyB64 =
      typeof bundle.privateKeyPkcs8 === 'string'
        ? bundle.privateKeyPkcs8
        : bytesToBase64(bundle.privateKeyPkcs8)
    const dekB64 =
      typeof bundle.personalVaultDek === 'string'
        ? bundle.personalVaultDek
        : await exportVaultDekRaw(bundle.personalVaultDek)
    const payload: RecoveryBundlePayload = {
      v: 1,
      privateKeyPkcs8: privateKeyB64,
      personalVaultDek: dekB64,
    }
    return await sealEnvelope(utf8(JSON.stringify(payload)), wrapKey, ENVELOPE_AAD.recoveryBundle)
  } finally {
    rkBytes.fill(0)
  }
}

export async function decryptRecoveryBundle(
  encryptedRecoveryBlob: string,
  recoveryKey: string,
): Promise<{ privateKeyPkcs8: Uint8Array<ArrayBuffer>; personalVaultDekRaw: string }> {
  assertCrypto()
  const rkBytes = parseRecoveryKey(recoveryKey)
  try {
    const wrapKey = await deriveRecoveryWrapKey(rkBytes)
    const plainBytes = await openEnvelope(encryptedRecoveryBlob, wrapKey, ENVELOPE_AAD.recoveryBundle)
    let parsed: unknown
    try {
      parsed = JSON.parse(new TextDecoder().decode(plainBytes))
    } catch {
      throw new AuthCryptoFormatError('invalid recovery bundle JSON')
    } finally {
      plainBytes.fill(0)
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new AuthCryptoFormatError('recovery bundle must be an object')
    }
    const candidate = parsed as Partial<RecoveryBundlePayload>
    if (
      candidate.v !== 1 ||
      typeof candidate.privateKeyPkcs8 !== 'string' ||
      typeof candidate.personalVaultDek !== 'string'
    ) {
      throw new AuthCryptoFormatError('invalid recovery bundle fields')
    }
    decodeBase64Sized(candidate.personalVaultDek, 32)
    let privateKeyPkcs8: Uint8Array<ArrayBuffer>
    try {
      privateKeyPkcs8 = base64ToBytes(candidate.privateKeyPkcs8)
    } catch {
      throw new AuthCryptoFormatError('invalid privateKeyPkcs8 in recovery bundle')
    }
    if (privateKeyPkcs8.length === 0) {
      throw new AuthCryptoFormatError('empty privateKeyPkcs8 in recovery bundle')
    }
    return {
      privateKeyPkcs8,
      personalVaultDekRaw: candidate.personalVaultDek,
    }
  } finally {
    rkBytes.fill(0)
  }
}

// --- Condivisione ECDH P-256 e Safety Fingerprint (PKT-25.8) ----------------

interface SerializedEcdhVaultEnvelope extends SerializedAesEnvelope {
  alg: 'ECDH-P256'
  epk: string
}

function shareWrapAad(vaultId: string): string {
  const cleanVaultId = vaultId.trim()
  if (!cleanVaultId) throw new AuthCryptoFormatError('vaultId cannot be empty')
  return `${ENVELOPE_AAD.vaultShareWrapPrefix}${cleanVaultId}`
}

/**
 * Calcola lo Safety Fingerprint breve (4 blocchi esadecimali da `SHA-256(publicKey)`).
 * Consente ai membri di verificare fuori banda la chiave pubblica dell'invitato.
 */
export async function computeSafetyFingerprint(publicKeySpki: string): Promise<string> {
  assertCrypto()
  await importUserPublicKey(publicKeySpki)
  const spkiBytes = base64ToBytes(publicKeySpki)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', spkiBytes))
  const hex = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, '0').toUpperCase()).join('')
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`
}

async function deriveVaultShareWrapKey(
  privateKey: CryptoKey,
  peerPublicKey: CryptoKey,
  vaultId: string,
): Promise<CryptoKey> {
  assertCrypto()
  const cleanVaultId = vaultId.trim()
  if (!cleanVaultId) throw new AuthCryptoFormatError('vaultId cannot be empty')
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPublicKey }, privateKey, 256)
  const shared = new Uint8Array(bits)
  try {
    return await hkdfDeriveAesKey(
      shared,
      `${HKDF_INFO.vaultSharePrefix}${cleanVaultId}`,
      ['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'],
      false,
    )
  } finally {
    shared.fill(0)
  }
}

/**
 * Cifra `vaultDEK` verso la chiave pubblica ECDH P-256 del destinatario tramite coppia effimera
 * e `HKDF-SHA-256` legato a `pocketly-vault-share-v1:<vaultId>`.
 */
export async function wrapVaultDekForRecipient(
  vaultDek: CryptoKey,
  recipientPublicKeySpki: string,
  vaultId: string,
): Promise<{ ephemeralPub: string; wrappedDek: string }> {
  assertCrypto()
  const recipientPubKey = await importUserPublicKey(recipientPublicKeySpki)
  const ephemeralPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
  const ephemeralSpki = new Uint8Array(await crypto.subtle.exportKey('spki', ephemeralPair.publicKey))
  const ephemeralPub = bytesToBase64(ephemeralSpki)
  const wrapKey = await deriveVaultShareWrapKey(ephemeralPair.privateKey, recipientPubKey, vaultId)
  const { iv, wrappedKey } = await wrapAesKey(vaultDek, wrapKey, shareWrapAad(vaultId))
  const envelope: SerializedAesEnvelope = { v: 1, iv, data: wrappedKey }
  return {
    ephemeralPub,
    wrappedDek: JSON.stringify(envelope),
  }
}

/**
 * Decifra `vaultDEK` ricevuto via invito o rotazione usando la chiave privata ECDH P-256 dell'utente.
 */
export async function unwrapVaultDekFromSender(
  wrappedDek: string,
  ephemeralPubSpki: string,
  recipientPrivateKey: CryptoKey,
  vaultId: string,
  options?: { extractable?: boolean },
): Promise<CryptoKey> {
  assertCrypto()
  const { iv, data } = parseEnvelope(wrappedDek)
  if (data.length !== WRAPPED_AES256_KEY_BYTES) {
    throw new AuthCryptoFormatError('unexpected wrapped shared vaultDEK byte length')
  }
  const ephemeralPubKey = await importUserPublicKey(ephemeralPubSpki)
  const wrapKey = await deriveVaultShareWrapKey(recipientPrivateKey, ephemeralPubKey, vaultId)
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      data,
      wrapKey,
      { name: 'AES-GCM', iv, additionalData: utf8(shareWrapAad(vaultId)) },
      { name: 'AES-GCM', length: 256 },
      options?.extractable ?? false,
      ['encrypt', 'decrypt'],
    )
  } catch {
    throw new AuthUnlockError('unable to unwrap shared vaultDEK')
  }
}

export function encodeEcdhWrappedDek(ephemeralPub: string, wrappedDek: string): string {
  if (!ephemeralPub || typeof ephemeralPub !== 'string') {
    throw new AuthCryptoFormatError('missing ephemeralPub for ECDH vault envelope')
  }
  const parsed = JSON.parse(wrappedDek) as Partial<SerializedAesEnvelope>
  if (parsed.v !== 1 || typeof parsed.iv !== 'string' || typeof parsed.data !== 'string') {
    throw new AuthCryptoFormatError('invalid wrappedDek envelope')
  }
  const combined: SerializedEcdhVaultEnvelope = {
    v: 1,
    alg: 'ECDH-P256',
    epk: ephemeralPub,
    iv: parsed.iv,
    data: parsed.data,
  }
  return JSON.stringify(combined)
}

export function isEcdhWrappedDek(wrappedDek: string): boolean {
  if (typeof wrappedDek !== 'string' || !wrappedDek) return false
  try {
    const parsed = JSON.parse(wrappedDek) as Partial<SerializedEcdhVaultEnvelope>
    return (
      parsed.v === 1 &&
      parsed.alg === 'ECDH-P256' &&
      typeof parsed.epk === 'string' &&
      parsed.epk.length > 0 &&
      typeof parsed.iv === 'string' &&
      typeof parsed.data === 'string'
    )
  } catch {
    return false
  }
}

// --- busta «self»: DEK degli archivi condivisi per chi la possiede -----------

interface SerializedSelfVaultEnvelope {
  v: 1
  alg: 'SELF-HKDF'
  iv: string
  data: string
}

const selfWrapInfo = (vaultId: string) => `pocketly-vault-self-v1:${vaultId}`

/**
 * Cifra una `vaultDEK` condivisa per se stessi, con una chiave derivata dalla propria chiave privata. Non dipende
 * dalla Master Password (quindi si recupera con la Recovery Key) e il server non può costruirne una falsa, come
 * invece potrebbe con una busta ECDH verso la propria chiave pubblica.
 */
export async function wrapVaultDekForSelf(
  vaultDek: CryptoKey,
  privateKeyPkcs8: Uint8Array<ArrayBuffer>,
  vaultId: string,
): Promise<string> {
  assertCrypto()
  const wrapKey = await hkdfDeriveAesKey(privateKeyPkcs8, selfWrapInfo(vaultId), ['wrapKey'])
  const { iv, wrappedKey } = await wrapAesKey(vaultDek, wrapKey, selfWrapInfo(vaultId))
  const envelope: SerializedSelfVaultEnvelope = { v: 1, alg: 'SELF-HKDF', iv, data: wrappedKey }
  return JSON.stringify(envelope)
}

export function isSelfWrappedDek(wrappedDek: string): boolean {
  try {
    return (JSON.parse(wrappedDek) as Partial<SerializedSelfVaultEnvelope>).alg === 'SELF-HKDF'
  } catch {
    return false
  }
}

async function unwrapVaultDekForSelf(
  wrappedDek: string,
  privateKeyPkcs8: Uint8Array<ArrayBuffer>,
  vaultId: string,
  extractable: boolean,
): Promise<CryptoKey> {
  const { iv, data } = parseEnvelope(wrappedDek)
  const wrapKey = await hkdfDeriveAesKey(privateKeyPkcs8, selfWrapInfo(vaultId), ['unwrapKey'])
  try {
    return await crypto.subtle.unwrapKey(
      'raw',
      data,
      wrapKey,
      { name: 'AES-GCM', iv, additionalData: utf8(selfWrapInfo(vaultId)) },
      { name: 'AES-GCM', length: 256 },
      extractable,
      ['encrypt', 'decrypt'],
    )
  } catch {
    throw new AuthUnlockError('unable to unwrap own shared vaultDEK')
  }
}

/**
 * Decifra `vault_members.wrapped_dek` sia quando è cifrata con `masterEncKey`
 * sia quando è stata ruotata verso la chiave pubblica del membro tramite ECDH P-256.
 */
export async function unwrapMemberVaultDek(
  params: {
    vaultId: string
    wrappedDek: string
    masterEncKey: CryptoKey
    encryptedPrivateKey?: string
    username?: string
    /** Chiave privata già decifrata: resta di chi chiama, che la azzera. */
    privateKeyPkcs8?: Uint8Array<ArrayBuffer>
  },
  options?: { extractable?: boolean },
): Promise<CryptoKey> {
  const self = isSelfWrappedDek(params.wrappedDek)
  if (!self && !isEcdhWrappedDek(params.wrappedDek)) {
    return unwrapVaultDek(params.wrappedDek, params.masterEncKey, options)
  }
  let privBytes = params.privateKeyPkcs8
  if (!privBytes) {
    if (!params.encryptedPrivateKey || !params.username) {
      throw new AuthUnlockError('missing encrypted private key for vaultDEK')
    }
    privBytes = await decryptUserPrivateKey(params.encryptedPrivateKey, params.masterEncKey, params.username)
  }
  try {
    if (self) {
      return await unwrapVaultDekForSelf(params.wrappedDek, privBytes, params.vaultId, options?.extractable ?? false)
    }
    const parsed = JSON.parse(params.wrappedDek) as SerializedEcdhVaultEnvelope
    const privKey = await importUserPrivateKey(privBytes, false)
    return await unwrapVaultDekFromSender(params.wrappedDek, parsed.epk, privKey, params.vaultId, options)
  } finally {
    if (!params.privateKeyPkcs8) privBytes.fill(0)
  }
}
