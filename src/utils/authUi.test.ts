import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import en from '@/i18n/en'
import itMessages from '@/i18n/it'
import {
  AuthCryptoFormatError,
  AuthUnlockError,
  CryptoUnavailableError,
  WeakMasterPasswordError,
} from '@/services/authCrypto'
import {
  HttpApiError,
  HttpAuthError,
  HttpBlockedError,
  HttpForbiddenError,
  HttpUnreachableError,
} from '@/services/http'
import { MasterKeyLockedError } from '@/stores/auth'
import { buildRecoveryKeyText, mapAccountError, sanitizeDownloadFilename } from './authUi'

describe('authUi', () => {
  it('costruisce nomi file sicuri e testo leggibile per la Recovery Key', () => {
    expect(sanitizeDownloadFilename('  Johanna.Rossi_1 ')).toBe('pocketly-recovery-key-johanna.rossi_1.txt')
    expect(sanitizeDownloadFilename('///')).toBe('pocketly-recovery-key.txt')

    const text = buildRecoveryKeyText({
      username: 'jonny',
      recoveryKey: 'PKLY-AAAA-BBBB',
      generatedAt: '2026-12-01 16:00',
      title: 'Pocketly Recovery',
      usernameLabel: 'Account',
      keyLabel: 'Key',
      createdLabel: 'Created',
      warning: 'Keep offline.',
    })
    expect(text).toContain('Account: jonny')
    expect(text).toContain('Key: PKLY-AAAA-BBBB')
    expect(text).toContain('Keep offline.')
  })

  it('mappa errori crittografici, di rete e API account nelle chiavi i18n corrette', () => {
    expect(mapAccountError(new WeakMasterPasswordError(['tooShort']))).toBe('weakPassword')
    expect(mapAccountError(new CryptoUnavailableError())).toBe('crypto')
    expect(mapAccountError(new HttpBlockedError())).toBe('blocked')
    expect(mapAccountError(new HttpUnreachableError('offline'))).toBe('offline')
    expect(mapAccountError(new HttpForbiddenError())).toBe('forbidden')
    expect(mapAccountError(new HttpAuthError())).toBe('invalidCredentials')
    expect(mapAccountError(new MasterKeyLockedError())).toBe('masterKeyLocked')
    expect(mapAccountError(new AuthUnlockError())).toBe('invalidRecoveryKey')
    expect(mapAccountError(new AuthCryptoFormatError('bad key'))).toBe('invalidRecoveryKey')
    expect(mapAccountError(new HttpApiError(409, 'username already exists', 'username_taken'))).toBe('usernameTaken')
    expect(mapAccountError(new HttpApiError(400, 'invalid invite', 'invalid_invite'))).toBe('invalidInvite')
    expect(mapAccountError(new HttpApiError(400, 'invalid reset token', 'invalid_reset_token'))).toBe('invalidResetToken')
    expect(mapAccountError(new HttpApiError(409, 'x', 'already_member'))).toBe('alreadyMember')
    expect(mapAccountError(new HttpApiError(409, 'pending invite already exists', 'invite_already_pending'))).toBe('invitePending')
    expect(mapAccountError(new HttpApiError(409, 'invite is no longer pending', 'invite_not_pending'))).toBe('invalidInvite')
    expect(mapAccountError(new Error('other'))).toBe('unknown')
  })

  it('compila senza errori di sintassi vue-i18n tutte le chiavi it ed en', () => {
    function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
      const keys: string[] = []
      for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k
        if (typeof v === 'string') keys.push(path)
        else if (Array.isArray(v)) v.forEach((_, idx) => keys.push(`${path}.${idx}`))
        else if (typeof v === 'object' && v !== null) keys.push(...collectKeys(v as Record<string, unknown>, path))
      }
      return keys
    }

    for (const [loc, messages] of [
      ['it', itMessages],
      ['en', en],
    ] as const) {
      const instance = createI18n({ legacy: false, locale: loc, messages: { [loc]: messages } })
      for (const key of collectKeys(messages as unknown as Record<string, unknown>)) {
        const rendered = instance.global.t(key, {
          username: '@mario.rossi',
          user: '@mario.rossi',
          min: 12,
          level: 'Ottima',
          name: 'Personale',
          when: 'oggi',
          device: 'PC',
        })
        expect(typeof rendered).toBe('string')
      }
    }
  })
})
