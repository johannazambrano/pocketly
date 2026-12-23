/**
 * Utility UI pure per i flussi account Zero-Knowledge (`PKT-25.7`):
 * regole password manager, download Blob `.txt` della Recovery Key e mappatura errori.
 */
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
import { MasterKeyLockedError, MemberKeyChangedError } from '@/stores/auth'

/** Regola `passwordrules` per Safari / Apple Passwords (allineata a `MIN_MASTER_PASSWORD_LENGTH = 12`). */
export const SAFARI_PASSWORD_RULES = 'minlength: 12; required: lower; required: upper; required: digit;'

export type AccountErrorKey =
  | 'invalidCredentials'
  | 'masterKeyLocked'
  | 'blocked'
  | 'offline'
  | 'forbidden'
  | 'invalidInvite'
  | 'alreadyMember'
  | 'invitePending'
  | 'memberKeyChanged'
  | 'usernameTaken'
  | 'invalidResetToken'
  | 'invalidRecoveryKey'
  | 'weakPassword'
  | 'crypto'
  | 'unknown'

export function sanitizeDownloadFilename(username: string): string {
  const safe = username
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return safe ? `pocketly-recovery-key-${safe}.txt` : 'pocketly-recovery-key.txt'
}

export function buildRecoveryKeyText(input: {
  username: string
  recoveryKey: string
  generatedAt: string
  title: string
  usernameLabel: string
  keyLabel: string
  createdLabel: string
  warning: string
}): string {
  return [
    input.title,
    '='.repeat(input.title.length),
    '',
    `${input.usernameLabel}: ${input.username}`,
    `${input.keyLabel}: ${input.recoveryKey}`,
    `${input.createdLabel}: ${input.generatedAt}`,
    '',
    input.warning,
    '',
  ].join('\n')
}

export function downloadTextFile(filename: string, content: string): void {
  if (typeof document === 'undefined') return
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function mapAccountError(err: unknown): AccountErrorKey {
  if (err instanceof WeakMasterPasswordError) return 'weakPassword'
  if (err instanceof CryptoUnavailableError) return 'crypto'
  if (err instanceof HttpBlockedError) return 'blocked'
  if (err instanceof HttpUnreachableError) return 'offline'
  if (err instanceof HttpForbiddenError) return 'forbidden'
  if (err instanceof MasterKeyLockedError) return 'masterKeyLocked'
  if (err instanceof MemberKeyChangedError) return 'memberKeyChanged'
  if (err instanceof HttpAuthError) return 'invalidCredentials'
  if (err instanceof AuthUnlockError || err instanceof AuthCryptoFormatError) return 'invalidRecoveryKey'
  if (err instanceof HttpApiError) {
    if (err.code === 'username_taken') return 'usernameTaken'
    if (err.code === 'invalid_invite' || err.code === 'invite_not_pending') return 'invalidInvite'
    if (err.code === 'already_member') return 'alreadyMember'
    if (err.code === 'invite_already_pending') return 'invitePending'
    if (err.code === 'invalid_reset_token') return 'invalidResetToken'
    if (err.code === 'invalid_credentials') return 'invalidCredentials'
  }
  return 'unknown'
}
