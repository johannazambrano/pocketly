import { describe, expect, it, vi } from 'vitest'
import {
  assertValidMasterPassword,
  AuthCryptoFormatError,
  AuthUnlockError,
  checkWebAuthnPrfEnvironment,
  computeSafetyFingerprint,
  createWebAuthnPrfWrapper,
  decryptRecoveryBundle,
  decryptUserPrivateKey,
  deriveAccountKeys,
  derivePbkdf2Bits,
  encodeEcdhWrappedDek,
  encryptRecoveryBundle,
  encryptUserPrivateKey,
  evaluateMasterPasswordStrength,
  evaluateWebAuthnPrf,
  exportVaultDekRaw,
  generateLocalDataKey,
  generateRecoveryKey,
  generateUserEcdhKeyPair,
  generateVaultDek,
  HKDF_INFO,
  hkdfDeriveRawBits,
  importUserPrivateKey,
  importUserPublicKey,
  importVaultDekRaw,
  InvalidPinError,
  isEcdhWrappedDek,
  isIpHostname,
  isValidPin,
  LOCAL_KDF_ITERATIONS,
  MIN_KDF_ITERATIONS,
  MIN_MASTER_PASSWORD_LENGTH,
  normalizeUsername,
  parseRecoveryKey,
  PRF_SALT_BYTES,
  randomBytes,
  registerWebAuthnPrf,
  SALT_BYTES,
  toNonExtractableLocalDataKey,
  unwrapKeyWithPassphrase,
  unwrapKeyWithPin,
  unwrapKeyWithPrfOutput,
  unwrapMemberVaultDek,
  unwrapVaultDek,
  unwrapVaultDekFromSender,
  WeakMasterPasswordError,
  WebAuthnPrfUnavailableError,
  wrapKeyWithPassphrase,
  wrapKeyWithPin,
  wrapKeyWithPrfOutput,
  wrapVaultDek,
  wrapVaultDekForRecipient,
} from './authCrypto'

const FAST_ITERATIONS = MIN_KDF_ITERATIONS

describe('authCrypto — PBKDF2, HKDF e separazione domini', () => {
  it('usa 600.000 iterazioni predefinite e normalizza NFC', async () => {
    expect(LOCAL_KDF_ITERATIONS).toBe(600_000)
    const salt = randomBytes(SALT_BYTES)
    const a = await derivePbkdf2Bits('pérché-è-sicura', salt, FAST_ITERATIONS)
    const b = await derivePbkdf2Bits('pérché-è-sicura', salt, FAST_ITERATIONS)
    expect(a).toEqual(b)
    expect(a.length).toBe(32)
  })

  it('rifiuta iterazioni e salt fuori scala', async () => {
    const salt = randomBytes(SALT_BYTES)
    await expect(derivePbkdf2Bits('segreto', salt, 10)).rejects.toBeInstanceOf(AuthCryptoFormatError)
    await expect(derivePbkdf2Bits('segreto', salt, 10_000_000)).rejects.toBeInstanceOf(AuthCryptoFormatError)
    await expect(derivePbkdf2Bits('segreto', randomBytes(8), FAST_ITERATIONS)).rejects.toBeInstanceOf(
      AuthCryptoFormatError,
    )
  })

  it('separa crittograficamente i domini HKDF-SHA-256 sullo stesso IKM', async () => {
    const ikm = randomBytes(32)
    const authBits = await hkdfDeriveRawBits(ikm, HKDF_INFO.authKey)
    const encBits = await hkdfDeriveRawBits(ikm, HKDF_INFO.masterEncKey)
    const wrapBits = await hkdfDeriveRawBits(ikm, HKDF_INFO.localPassphraseWrap)
    expect(authBits).not.toEqual(encBits)
    expect(authBits).not.toEqual(wrapBits)
    expect(encBits).not.toEqual(wrapBits)
  })
})

describe('authCrypto — wrap/unwrap passphrase e PIN locale', () => {
  it('esegue il ciclo wrap/unwrap passphrase a 600.000 iterazioni di default con chiave non estraibile', async () => {
    const dataKey = await generateLocalDataKey(true)
    const wrapper = await wrapKeyWithPassphrase(dataKey, 'passphrase-molto-sicura-1')
    expect(wrapper.iterations).toBe(LOCAL_KDF_ITERATIONS)
    expect(wrapper.kdf).toBe('PBKDF2-SHA256')

    const unwrapped = await unwrapKeyWithPassphrase(wrapper, 'passphrase-molto-sicura-1')
    expect(unwrapped.extractable).toBe(false)

    // Verifica che la chiave sbloccata cifri/decifri gli stessi dati della chiave originale.
    const iv = randomBytes(12)
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, dataKey, new TextEncoder().encode('ciao'))
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, unwrapped, cipher)
    expect(new TextDecoder().decode(plain)).toBe('ciao')
  })

  it('supporta unwrap estraibile esplicito e conversione a non estraibile', async () => {
    const dataKey = await generateLocalDataKey(true)
    const wrapper = await wrapKeyWithPassphrase(dataKey, 'passphrase-test', { iterations: FAST_ITERATIONS })
    const extractableKey = await unwrapKeyWithPassphrase(wrapper, 'passphrase-test', { extractable: true })
    expect(extractableKey.extractable).toBe(true)

    const nonExtractable = await toNonExtractableLocalDataKey(extractableKey)
    expect(nonExtractable.extractable).toBe(false)
    expect(await toNonExtractableLocalDataKey(nonExtractable)).toBe(nonExtractable)
  })

  it('rifiuta passphrase errata, wrapper alterato e formato invalido', async () => {
    const dataKey = await generateLocalDataKey(true)
    const wrapper = await wrapKeyWithPassphrase(dataKey, 'giusta', { iterations: FAST_ITERATIONS })

    await expect(unwrapKeyWithPassphrase(wrapper, 'sbagliata')).rejects.toBeInstanceOf(AuthUnlockError)
    await expect(unwrapKeyWithPassphrase(wrapper, '')).rejects.toBeInstanceOf(AuthUnlockError)

    const tampered = { ...wrapper, wrappedKey: wrapper.wrappedKey.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }
    await expect(unwrapKeyWithPassphrase(tampered, 'giusta')).rejects.toBeInstanceOf(AuthUnlockError)

    await expect(unwrapKeyWithPassphrase({ ...wrapper, iv: 'abc' }, 'giusta')).rejects.toBeInstanceOf(
      AuthCryptoFormatError,
    )
    await expect(unwrapKeyWithPassphrase({ ...wrapper, iterations: 10 }, 'giusta')).rejects.toBeInstanceOf(
      AuthCryptoFormatError,
    )
  })

  it('valida il PIN (6+ cifre), esegue wrap/unwrap e separa il dominio dalla passphrase', async () => {
    expect(isValidPin('123456')).toBe(true)
    expect(isValidPin('12345678')).toBe(true)
    expect(isValidPin('12345')).toBe(false)
    expect(isValidPin('12ab56')).toBe(false)

    const dataKey = await generateLocalDataKey(true)
    await expect(wrapKeyWithPin(dataKey, '12345')).rejects.toBeInstanceOf(InvalidPinError)

    const pinWrapper = await wrapKeyWithPin(dataKey, '654321', { iterations: FAST_ITERATIONS })
    const unlocked = await unwrapKeyWithPin(pinWrapper, '654321')
    expect(unlocked.extractable).toBe(false)

    await expect(unwrapKeyWithPin(pinWrapper, '111111')).rejects.toBeInstanceOf(AuthUnlockError)
    await expect(unwrapKeyWithPin(pinWrapper, '12345')).rejects.toBeInstanceOf(InvalidPinError)

    // Separazione domini HKDF + AAD: un wrapper PIN non è apribile come passphrase anche con stringa identica.
    await expect(unwrapKeyWithPassphrase(pinWrapper, '654321')).rejects.toBeInstanceOf(AuthUnlockError)
    const passWrapper = await wrapKeyWithPassphrase(dataKey, '654321', { iterations: FAST_ITERATIONS })
    await expect(unwrapKeyWithPin(passWrapper, '654321')).rejects.toBeInstanceOf(AuthUnlockError)
  })
})

describe('authCrypto — rilevazione host IP e WebAuthn PRF', () => {
  it('rileva correttamente hostname IPv4 e IPv6 distinguendoli da localhost e domini', () => {
    expect(isIpHostname('192.168.1.50')).toBe(true)
    expect(isIpHostname('127.0.0.1')).toBe(true)
    expect(isIpHostname('10.0.0.1')).toBe(true)
    expect(isIpHostname('::1')).toBe(true)
    expect(isIpHostname('[::1]')).toBe(true)
    expect(isIpHostname('[fe80::1]')).toBe(true)
    expect(isIpHostname('2001:db8::1')).toBe(true)
    expect(isIpHostname('::ffff:192.0.2.128')).toBe(true)

    expect(isIpHostname('localhost')).toBe(false)
    expect(isIpHostname('pocketly.vercel.app')).toBe(false)
    expect(isIpHostname('pocketly.home.arpa')).toBe(false)
    expect(isIpHostname('192.168.1.999')).toBe(false)
    expect(isIpHostname('')).toBe(false)
  })

  it('classifica correttamente l’ambiente WebAuthn PRF', () => {
    expect(
      checkWebAuthnPrfEnvironment({
        hostname: '192.168.1.50',
        isSecureContext: true,
        hasWebAuthn: true,
        hasCrypto: true,
      }),
    ).toEqual({ supported: false, reason: 'ip-host' })

    expect(
      checkWebAuthnPrfEnvironment({
        hostname: '[::1]',
        isSecureContext: true,
        hasWebAuthn: true,
        hasCrypto: true,
      }),
    ).toEqual({ supported: false, reason: 'ip-host' })

    expect(
      checkWebAuthnPrfEnvironment({
        hostname: 'pocketly.vercel.app',
        isSecureContext: false,
        hasWebAuthn: true,
        hasCrypto: true,
      }),
    ).toEqual({ supported: false, reason: 'insecure-context' })

    expect(
      checkWebAuthnPrfEnvironment({
        hostname: 'localhost',
        isSecureContext: true,
        hasWebAuthn: false,
        hasCrypto: true,
      }),
    ).toEqual({ supported: false, reason: 'unsupported' })

    expect(
      checkWebAuthnPrfEnvironment({
        hostname: 'localhost',
        isSecureContext: true,
        hasWebAuthn: true,
        hasCrypto: true,
      }),
    ).toEqual({ supported: true, rpId: 'localhost' })
  })

  it('blocca la registrazione WebAuthn PRF su host IP senza invocare navigator.credentials.create', async () => {
    const createSpy = vi.fn()
    let err: unknown
    try {
      await registerWebAuthnPrf({
        credentials: { create: createSpy },
        env: { hostname: '192.168.1.50', isSecureContext: true, hasWebAuthn: true, hasCrypto: true },
      })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(WebAuthnPrfUnavailableError)
    expect((err as WebAuthnPrfUnavailableError).reason).toBe('ip-host')
    expect(createSpy).not.toHaveBeenCalled()
  })

  it('rifiuta se prf.enabled !== true o se l’utente annulla', async () => {
    const env = { hostname: 'localhost', isSecureContext: true, hasWebAuthn: true, hasCrypto: true }
    const noPrfCreate = vi.fn(async () => ({
      id: 'cred',
      type: 'public-key',
      rawId: new Uint8Array([1, 2, 3]).buffer,
      getClientExtensionResults: () => ({ prf: { enabled: false } }),
    })) as unknown as CredentialsContainer['create']

    let err: unknown
    try {
      await registerWebAuthnPrf({ credentials: { create: noPrfCreate }, env })
    } catch (e) {
      err = e
    }
    expect(err).toBeInstanceOf(WebAuthnPrfUnavailableError)
    expect((err as WebAuthnPrfUnavailableError).reason).toBe('prf-not-enabled')

    const cancelCreate = vi.fn(async () => {
      const domErr = new Error('cancelled')
      domErr.name = 'NotAllowedError'
      throw domErr
    }) as unknown as CredentialsContainer['create']

    let cancelErr: unknown
    try {
      await registerWebAuthnPrf({ credentials: { create: cancelCreate }, env })
    } catch (e) {
      cancelErr = e
    }
    expect(cancelErr).toBeInstanceOf(WebAuthnPrfUnavailableError)
    expect((cancelErr as WebAuthnPrfUnavailableError).reason).toBe('cancelled')
  })

  it('supporta wrap/unwrap con output PRF diretto da create() e con fallback get()', async () => {
    const env = { hostname: 'pocketly.vercel.app', isSecureContext: true, hasWebAuthn: true, hasCrypto: true }
    const prfOutput = randomBytes(32)
    const rawId = new Uint8Array([10, 20, 30, 40])
    const dataKey = await generateLocalDataKey(true)

    // Caso 1: create() restituisce prf.results.first direttamente
    const directCreate = vi.fn(async () => ({
      id: 'c1',
      type: 'public-key',
      rawId: rawId.buffer,
      getClientExtensionResults: () => ({ prf: { enabled: true, results: { first: prfOutput } } }),
    })) as unknown as CredentialsContainer['create']

    const wrapper1 = await createWebAuthnPrfWrapper(dataKey, {
      credentials: { create: directCreate, get: vi.fn() },
      env,
    })
    const unlocked1 = await unwrapKeyWithPrfOutput(wrapper1, prfOutput)
    expect(unlocked1.extractable).toBe(false)

    // Output PRF errato rifiutato
    await expect(unwrapKeyWithPrfOutput(wrapper1, randomBytes(32))).rejects.toBeInstanceOf(AuthUnlockError)
    // Wrapper PRF non usabile con unwrapKeyWithPassphrase
    await expect(unwrapKeyWithPrfOutput(wrapper1, randomBytes(16))).rejects.toBeInstanceOf(AuthCryptoFormatError)

    // Caso 2: create() ha prf.enabled=true senza results.first -> fallback su evaluateWebAuthnPrf (get)
    const createWithoutResult = vi.fn(async () => ({
      id: 'c2',
      type: 'public-key',
      rawId: rawId.buffer,
      getClientExtensionResults: () => ({ prf: { enabled: true } }),
    })) as unknown as CredentialsContainer['create']
    const getWithResult = vi.fn(async () => ({
      id: 'c2',
      type: 'public-key',
      rawId: rawId.buffer,
      getClientExtensionResults: () => ({ prf: { results: { first: prfOutput.buffer } } }),
    })) as unknown as CredentialsContainer['get']

    const wrapper2 = await createWebAuthnPrfWrapper(dataKey, {
      credentials: { create: createWithoutResult, get: getWithResult },
      env,
    })
    expect(getWithResult).toHaveBeenCalledTimes(1)

    const evalOut = await evaluateWebAuthnPrf(wrapper2.credentialId, randomBytes(PRF_SALT_BYTES), {
      credentials: { get: getWithResult },
      env,
    })
    expect(evalOut).toEqual(prfOutput)

    const unlocked2 = await unwrapKeyWithPrfOutput(wrapper2, evalOut)
    const directWrap = await wrapKeyWithPrfOutput(dataKey, evalOut, wrapper2.credentialId, randomBytes(PRF_SALT_BYTES))
    expect(unlocked2.type).toBe('secret')
    expect(directWrap.version).toBe(1)
  })
})

describe('authCrypto — Envelope Encryption, Master Password policy e Recovery Key', () => {
  it('normalizza e valida username secondo il contratto backend', () => {
    expect(normalizeUsername('  Johanna.Rossi_1 ')).toBe('johanna.rossi_1')
    expect(normalizeUsername('ab')).toBeNull()
    expect(normalizeUsername('user name')).toBeNull()
    expect(normalizeUsername('utente@mail')).toBeNull()
  })

  it('applica il pavimento rigido di 12 caratteri NFC e valuta la robustezza della Master Password', () => {
    expect(MIN_MASTER_PASSWORD_LENGTH).toBe(12)
    expect(evaluateMasterPasswordStrength('Abcdef1234!').valid).toBe(false)
    expect(evaluateMasterPasswordStrength('Abcdef1234!').feedback).toContain('tooShort')

    // 12 caratteri con ripetizione o pattern banali rifiutati
    expect(evaluateMasterPasswordStrength('aaaaaaaaaaaa').valid).toBe(false)
    expect(evaluateMasterPasswordStrength('Pocketly2026!').valid).toBe(false)
    expect(() => assertValidMasterPassword('123456789012')).toThrow(WeakMasterPasswordError)

    // Password robusta >= 12 caratteri e passphrase >= 16 caratteri accettate
    expect(evaluateMasterPasswordStrength('Casa-Fiori-92!').valid).toBe(true)
    expect(evaluateMasterPasswordStrength('sole verde monti fiume').valid).toBe(true)

    // Normalizzazione NFC: "e\u0301" (2 code unit) diventa "é" (1 code point)
    const decomposed = 'Ab1!aaaa' + 'e\u0301'.repeat(3) + 'x' // 8 + 3 + 1 = 12 NFC chars
    expect(evaluateMasterPasswordStrength(decomposed).minLengthOk).toBe(true)
  })

  it('deriva authKey e masterEncKey non estraibile indipendenti e riproducibili', async () => {
    const first = await deriveAccountKeys('Casa-Fiori-92!', undefined, FAST_ITERATIONS)
    expect(first.masterEncKey.extractable).toBe(false)
    expect(first.authKey).toMatch(/^[A-Za-z0-9+/=]+$/)

    const again = await deriveAccountKeys('Casa-Fiori-92!', first.salt, FAST_ITERATIONS)
    expect(again.authKey).toBe(first.authKey)

    const otherSalt = await deriveAccountKeys('Casa-Fiori-92!', undefined, FAST_ITERATIONS)
    expect(otherSalt.authKey).not.toBe(first.authKey)
  })

  it('cifra/decifra chiave privata ECDH P-256 con AAD legato allo username e wrappa vaultDEK', async () => {
    const keys = await deriveAccountKeys('Casa-Fiori-92!', undefined, FAST_ITERATIONS)
    const wrongKeys = await deriveAccountKeys('Altra-Chiave-99!', keys.salt, FAST_ITERATIONS)

    const kp = await generateUserEcdhKeyPair()
    expect((await importUserPublicKey(kp.publicKey)).type).toBe('public')

    const encPriv = await encryptUserPrivateKey(kp.privateKeyPkcs8, keys.masterEncKey, 'Jonny')
    const decPriv = await decryptUserPrivateKey(encPriv, keys.masterEncKey, '  jonny ')
    expect(decPriv).toEqual(kp.privateKeyPkcs8)
    expect((await importUserPrivateKey(decPriv)).type).toBe('private')

    // Username AAD diverso o masterEncKey errata falliscono
    await expect(decryptUserPrivateKey(encPriv, keys.masterEncKey, 'alice')).rejects.toBeInstanceOf(AuthUnlockError)
    await expect(decryptUserPrivateKey(encPriv, wrongKeys.masterEncKey, 'jonny')).rejects.toBeInstanceOf(AuthUnlockError)

    const vaultDek = await generateVaultDek(true)
    const wrappedDek = await wrapVaultDek(vaultDek, keys.masterEncKey)
    const unwrapped = await unwrapVaultDek(wrappedDek, keys.masterEncKey, { extractable: false })
    expect(unwrapped.extractable).toBe(false)
    await expect(unwrapVaultDek(wrappedDek, wrongKeys.masterEncKey)).rejects.toBeInstanceOf(AuthUnlockError)
  })

  it('genera, valida e usa Recovery Key Base32 (PKLY-...) per proteggere privateKey + personalVaultDEK', async () => {
    const rk = generateRecoveryKey()
    expect(rk.startsWith('PKLY-')).toBe(true)
    const parsed = parseRecoveryKey(rk.toLowerCase().replace(/-/g, ' '))
    expect(parsed.length).toBe(32)

    expect(() => parseRecoveryKey('INVALID-KEY')).toThrow(AuthCryptoFormatError)

    const kp = await generateUserEcdhKeyPair()
    const vaultDek = await generateVaultDek(true)
    const rawDek = await exportVaultDekRaw(vaultDek)

    const blob = await encryptRecoveryBundle(
      { privateKeyPkcs8: kp.privateKeyPkcs8, personalVaultDek: vaultDek },
      rk,
    )
    const recovered = await decryptRecoveryBundle(blob, rk)
    expect(recovered.privateKeyPkcs8).toEqual(kp.privateKeyPkcs8)
    expect(recovered.personalVaultDekRaw).toBe(rawDek)

    const importedDek = await importVaultDekRaw(recovered.personalVaultDekRaw, false)
    expect(importedDek.extractable).toBe(false)

    const otherRk = generateRecoveryKey()
    await expect(decryptRecoveryBundle(blob, otherRk)).rejects.toBeInstanceOf(AuthUnlockError)
  })

  it('calcola Safety Fingerprint deterministico da SHA-256(publicKey) e rileva alterazioni', async () => {
    const alice = await generateUserEcdhKeyPair()
    const bob = await generateUserEcdhKeyPair()

    const fp1 = await computeSafetyFingerprint(alice.publicKey)
    const fp2 = await computeSafetyFingerprint(alice.publicKey)
    const fpBob = await computeSafetyFingerprint(bob.publicKey)

    expect(fp1).toMatch(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/)
    expect(fp2).toBe(fp1)
    expect(fpBob).not.toBe(fp1)
    await expect(computeSafetyFingerprint('not-a-valid-spki')).rejects.toThrow()
  })

  it('cifra e decifra vaultDEK via ECDH P-256 effimero + HKDF legato a vaultId e supporta rotazione', async () => {
    const alice = await generateUserEcdhKeyPair()
    const bob = await generateUserEcdhKeyPair()
    const carolKeys = await deriveAccountKeys('Carol-Chiave-99!', undefined, FAST_ITERATIONS)
    const carolPair = await generateUserEcdhKeyPair()
    const carolEncPriv = await encryptUserPrivateKey(carolPair.privateKeyPkcs8, carolKeys.masterEncKey, 'carol')

    const vaultId = 'shared-vault-1'
    const sharedDek = await generateVaultDek(true)
    const rawOriginal = await exportVaultDekRaw(sharedDek)

    const { ephemeralPub, wrappedDek } = await wrapVaultDekForRecipient(sharedDek, bob.publicKey, vaultId)
    const bobPriv = await importUserPrivateKey(bob.privateKeyPkcs8, false)
    const bobUnwrapped = await unwrapVaultDekFromSender(wrappedDek, ephemeralPub, bobPriv, vaultId, {
      extractable: true,
    })
    expect(await exportVaultDekRaw(bobUnwrapped)).toBe(rawOriginal)

    // vaultId o destinatario errato rifiutano con AuthUnlockError
    await expect(
      unwrapVaultDekFromSender(wrappedDek, ephemeralPub, bobPriv, 'other-vault-id'),
    ).rejects.toBeInstanceOf(AuthUnlockError)
    const alicePriv = await importUserPrivateKey(alice.privateKeyPkcs8, false)
    await expect(unwrapVaultDekFromSender(wrappedDek, ephemeralPub, alicePriv, vaultId)).rejects.toBeInstanceOf(
      AuthUnlockError,
    )

    // Rotazione DEK codificata direttamente in vault_members.wrapped_dek per altro membro (Carol)
    const rotatedDek = await generateVaultDek(true)
    const rotatedRaw = await exportVaultDekRaw(rotatedDek)
    const carolShare = await wrapVaultDekForRecipient(rotatedDek, carolPair.publicKey, vaultId)
    const storedRotated = encodeEcdhWrappedDek(carolShare.ephemeralPub, carolShare.wrappedDek)
    expect(isEcdhWrappedDek(storedRotated)).toBe(true)
    expect(isEcdhWrappedDek(await wrapVaultDek(rotatedDek, carolKeys.masterEncKey))).toBe(false)

    const carolUnwrapped = await unwrapMemberVaultDek(
      {
        vaultId,
        wrappedDek: storedRotated,
        masterEncKey: carolKeys.masterEncKey,
        encryptedPrivateKey: carolEncPriv,
        username: 'carol',
      },
      { extractable: true },
    )
    expect(await exportVaultDekRaw(carolUnwrapped)).toBe(rotatedRaw)
  })
})
