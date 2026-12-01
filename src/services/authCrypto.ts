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

export const HKDF_INFO = {
  localPassphraseWrap: 'pocketly-local-passphrase-wrap-v1',
  localPinWrap: 'pocketly-local-pin-wrap-v1',
  localPrfWrap: 'pocketly-local-prf-wrap-v1',
  authKey: 'pocketly-auth-v1',
  masterEncKey: 'pocketly-enc-v1',
} as const

export const WRAP_AAD = {
  passphrase: 'pocketly-local-wrap-v1:passphrase',
  pin: 'pocketly-local-wrap-v1:pin',
  prf: 'pocketly-local-wrap-v1:prf',
} as const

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
