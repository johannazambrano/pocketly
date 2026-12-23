/**
 * Client REST per le API account v2 (`/api/auth/*`, `/api/sessions/*`, `/api/admin/*`, `/api/vaults/*`)
 * costruito sopra `services/http.ts` con `credentials: 'same-origin'` e protezione CSRF `X-Pocketly-Client: 1`.
 */
import type { EncryptedBackupV2 } from '@/services/backupCrypto'
import {
  createHttpClient,
  HttpApiError,
  HttpForbiddenError,
  HttpGoneError,
  HttpUnreachableError,
  type HttpCall,
} from '@/services/http'

export type AuthMode = 'accounts' | 'legacy'

export interface ServerHealthInfo {
  available: boolean
  api: number
  authMode: AuthMode
}

export interface KdfParams {
  kdf: 'PBKDF2-SHA256'
  iterations: number
  salt: string
}

export interface AccountUser {
  id: string
  username: string
  role: 'admin' | 'member'
  kdfSalt: string
  kdfIterations: number
  publicKey: string
  encryptedPrivateKey: string
}

export interface VaultMembership {
  id: string
  kind: 'personal' | 'shared'
  name: string
  keyVersion: number
  role: 'owner' | 'editor'
  wrappedDek: string
}

export interface AuthSessionPayload {
  accessToken: string
  expiresIn: number
  sessionId: string
  user: AccountUser
  vaults: VaultMembership[]
}

export interface RegisterPayload {
  inviteCode: string
  username: string
  kdfSalt: string
  kdfIterations: number
  authKey: string
  publicKey: string
  encryptedPrivateKey: string
  encryptedRecoveryBlob?: string
  wrappedDek: string
  vaultName?: string
  deviceId: string
  deviceName: string
}

export interface LoginPayload {
  username: string
  authKey: string
  deviceId: string
  deviceName: string
}

export interface ChangePasswordPayload {
  currentAuthKey: string
  newAuthKey: string
  newKdfSalt: string
  newKdfIterations: number
  encryptedPrivateKey: string
  vaultDeks: Record<string, string>
  encryptedRecoveryBlob?: string
  revokeOtherSessions?: boolean
}

export interface RecoveryBlobPayload {
  encryptedRecoveryBlob: string
  vaults: Array<{
    id: string
    kind: 'personal' | 'shared'
    name: string
    keyVersion: number
    wrappedDek: string
  }>
}

export interface RecoverAccountPayload {
  username: string
  resetToken: string
  newAuthKey: string
  newKdfSalt: string
  newKdfIterations: number
  encryptedPrivateKey: string
  vaultDeks: Record<string, string>
  encryptedRecoveryBlob?: string
  deviceId: string
  deviceName: string
}

export interface DeviceSessionInfo {
  id: string
  deviceId: string
  deviceName: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  current: boolean
}

export interface InviteInfo {
  id: string
  role: 'admin' | 'member'
  expiresAt: string
  usedAt: string | null
  usedBy: string | null
  revokedAt: string | null
  status: 'active' | 'used' | 'expired' | 'revoked'
}

export interface CreatedInvite {
  id: string
  code: string
  role: 'admin' | 'member'
  expiresAt: string
}

export interface PasswordResetTokenInfo {
  id: string
  username: string
  resetToken: string
  expiresAt: string
}

export interface UserPublicKeyInfo {
  userId: string
  username: string
  publicKey: string
}

export interface VaultMemberInfo {
  userId: string
  username: string
  publicKey: string
  role: 'owner' | 'editor'
  keyVersion: number
  addedAt: string
}

export interface PendingOutgoingVaultInvite {
  id: string
  invitedUserId: string
  invitedUsername: string
  keyVersion: number
  createdAt: string
}

export interface VaultMembersResponse {
  vault: {
    id: string
    kind: 'personal' | 'shared'
    name: string
    keyVersion: number
  }
  members: VaultMemberInfo[]
  pendingInvites: PendingOutgoingVaultInvite[]
}

export interface CreatedVaultInvite {
  id: string
  vaultId: string
  invitedUserId: string
  invitedUsername: string
  keyVersion: number
  status: 'pending'
  createdAt: string
}

export interface ReceivedVaultInvite {
  id: string
  vaultId: string
  vaultName: string
  vaultKind: 'personal' | 'shared'
  invitedByUserId: string
  invitedByUsername: string
  ephemeralPub: string
  wrappedDek: string
  keyVersion: number
  status: 'pending'
  createdAt: string
}

export interface RemoveVaultMemberResult {
  vaultId: string
  removedUserId: string
  keyVersion: number
  wrappedDek: string
}

export interface AuthApi {
  getHealth(): Promise<ServerHealthInfo>
  getKdfParams(username: string): Promise<KdfParams>
  register(payload: RegisterPayload): Promise<AuthSessionPayload>
  login(payload: LoginPayload): Promise<AuthSessionPayload>
  refresh(): Promise<AuthSessionPayload>
  logout(accessToken?: string | null): Promise<void>
  changePassword(accessToken: string, payload: ChangePasswordPayload): Promise<void>
  getRecoveryBlob(username: string, resetToken: string): Promise<RecoveryBlobPayload>
  recover(payload: RecoverAccountPayload): Promise<AuthSessionPayload>
  listSessions(accessToken: string): Promise<DeviceSessionInfo[]>
  revokeSession(accessToken: string, sessionId: string): Promise<void>
  listInvites(accessToken: string): Promise<InviteInfo[]>
  createInvite(accessToken: string, options?: { role?: 'admin' | 'member'; ttlHours?: number }): Promise<CreatedInvite>
  revokeInvite(accessToken: string, inviteId: string): Promise<void>
  createPasswordReset(accessToken: string, username: string, ttlHours?: number): Promise<PasswordResetTokenInfo>
  listVaults(accessToken: string): Promise<VaultMembership[]>
  createVault(
    accessToken: string,
    payload: { id?: string; name: string; kind?: 'personal' | 'shared'; wrappedDek: string },
  ): Promise<VaultMembership>
  getUserPublicKey(accessToken: string, username: string): Promise<UserPublicKeyInfo>
  listVaultMembers(accessToken: string, vaultId: string): Promise<VaultMembersResponse>
  inviteToVault(
    accessToken: string,
    vaultId: string,
    payload: { username: string; ephemeralPub: string; wrappedDek: string; keyVersion: number },
  ): Promise<CreatedVaultInvite>
  listReceivedVaultInvites(accessToken: string): Promise<ReceivedVaultInvite[]>
  acceptVaultInvite(
    accessToken: string,
    vaultId: string,
    inviteId: string,
    payload: { wrappedDek: string },
  ): Promise<VaultMembership>
  declineVaultInvite(accessToken: string, vaultId: string, inviteId: string): Promise<void>
  revokeVaultInvite(accessToken: string, vaultId: string, inviteId: string): Promise<void>
  removeVaultMember(
    accessToken: string,
    vaultId: string,
    userId: string,
    payload: {
      expectedKeyVersion: number
      memberDeks: Record<string, string>
      /** Dati del vault ricifrati con la nuova chiave: obbligatori se il server ne ha. */
      snapshot?: { baseVersion: number; payload: EncryptedBackupV2 }
    },
  ): Promise<RemoveVaultMemberResult>
}

async function parseErrorResponse(res: Response): Promise<never> {
  let errorMsg = `status ${res.status}`
  let code: string | undefined
  try {
    // Il server manda `{ error: <codice>, message: <testo> }`; le risposte più semplici hanno solo `error`.
    const body = (await res.json()) as { error?: unknown; message?: unknown }
    if (typeof body.error === 'string' && body.error) {
      errorMsg = body.error
      if (/^[a-z_]+$/.test(body.error)) code = body.error
    }
    if (typeof body.message === 'string' && body.message) errorMsg = body.message
  } catch {
    // Corpo non JSON: si mantiene il messaggio di stato HTTP.
  }
  if (res.status === 403) throw new HttpForbiddenError(errorMsg)
  if (res.status === 410) throw new HttpGoneError(errorMsg)
  if (res.status >= 400 && res.status < 500) throw new HttpApiError(res.status, errorMsg, code)
  throw new HttpUnreachableError(errorMsg)
}

async function readJsonOrThrow<T>(res: Response): Promise<T> {
  if (!res.ok) await parseErrorResponse(res)
  return (await res.json()) as T
}

export function createAuthApi(customCall?: HttpCall): AuthApi {
  const call =
    customCall ??
    createHttpClient({
      baseUrl: '/api',
      credentials: 'same-origin',
      defaultHeaders: { 'X-Pocketly-Client': '1' },
    })

  const jsonHeaders = (accessToken?: string | null): Record<string, string> => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`
    return headers
  }

  const bearerHeaders = (accessToken: string): Record<string, string> => ({
    Authorization: `Bearer ${accessToken}`,
  })

  return {
    async getHealth() {
      try {
        const res = await call('/health', { method: 'GET' })
        if (!res.ok) return { available: false, api: 0, authMode: 'legacy' }
        const body = (await res.json()) as { service?: unknown; api?: unknown; authMode?: unknown }
        if (body.service !== 'pocketly-sync') return { available: false, api: 0, authMode: 'legacy' }
        return {
          available: true,
          api: typeof body.api === 'number' ? body.api : 1,
          authMode: body.authMode === 'accounts' ? 'accounts' : 'legacy',
        }
      } catch {
        return { available: false, api: 0, authMode: 'legacy' }
      }
    },

    async getKdfParams(username) {
      const res = await call('/auth/params', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ username }),
      })
      return readJsonOrThrow<KdfParams>(res)
    },

    async register(payload) {
      const res = await call('/auth/register', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      return readJsonOrThrow<AuthSessionPayload>(res)
    },

    async login(payload) {
      const res = await call('/auth/login', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      return readJsonOrThrow<AuthSessionPayload>(res)
    },

    async refresh() {
      const res = await call('/auth/refresh', {
        method: 'POST',
        headers: jsonHeaders(),
        body: '{}',
      })
      return readJsonOrThrow<AuthSessionPayload>(res)
    },

    async logout(accessToken) {
      const res = await call('/auth/logout', {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: '{}',
      })
      if (!res.ok) await parseErrorResponse(res)
    },

    async changePassword(accessToken, payload) {
      const res = await call('/auth/change-password', {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(payload),
      })
      if (!res.ok) await parseErrorResponse(res)
    },

    async getRecoveryBlob(username, resetToken) {
      const res = await call('/auth/recover/blob', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ username, resetToken }),
      })
      return readJsonOrThrow<RecoveryBlobPayload>(res)
    },

    async recover(payload) {
      const res = await call('/auth/recover', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify(payload),
      })
      return readJsonOrThrow<AuthSessionPayload>(res)
    },

    async listSessions(accessToken) {
      const res = await call('/sessions', { method: 'GET', headers: bearerHeaders(accessToken) })
      const body = await readJsonOrThrow<{ sessions: DeviceSessionInfo[] }>(res)
      return body.sessions
    },

    async revokeSession(accessToken, sessionId) {
      const res = await call(`/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE',
        headers: bearerHeaders(accessToken),
      })
      if (!res.ok) await parseErrorResponse(res)
    },

    async listInvites(accessToken) {
      const res = await call('/admin/invites', { method: 'GET', headers: bearerHeaders(accessToken) })
      const body = await readJsonOrThrow<{ invites: InviteInfo[] }>(res)
      return body.invites
    },

    async createInvite(accessToken, options) {
      const res = await call('/admin/invites', {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(options ?? {}),
      })
      return readJsonOrThrow<CreatedInvite>(res)
    },

    async revokeInvite(accessToken, inviteId) {
      const res = await call(`/admin/invites/${encodeURIComponent(inviteId)}`, {
        method: 'DELETE',
        headers: bearerHeaders(accessToken),
      })
      if (!res.ok) await parseErrorResponse(res)
    },

    async createPasswordReset(accessToken, username, ttlHours) {
      const res = await call('/admin/password-resets', {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(ttlHours === undefined ? { username } : { username, ttlHours }),
      })
      return readJsonOrThrow<PasswordResetTokenInfo>(res)
    },

    async listVaults(accessToken) {
      const res = await call('/vaults', { method: 'GET', headers: bearerHeaders(accessToken) })
      const body = await readJsonOrThrow<{ vaults: VaultMembership[] }>(res)
      return body.vaults
    },

    async createVault(accessToken, payload) {
      const res = await call('/vaults', {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(payload),
      })
      const body = await readJsonOrThrow<{ vault: VaultMembership }>(res)
      return body.vault
    },

    async getUserPublicKey(accessToken, username) {
      const res = await call(`/users/${encodeURIComponent(username)}/public-key`, {
        method: 'GET',
        headers: bearerHeaders(accessToken),
      })
      return readJsonOrThrow<UserPublicKeyInfo>(res)
    },

    async listVaultMembers(accessToken, vaultId) {
      const res = await call(`/vaults/${encodeURIComponent(vaultId)}/members`, {
        method: 'GET',
        headers: bearerHeaders(accessToken),
      })
      return readJsonOrThrow<VaultMembersResponse>(res)
    },

    async inviteToVault(accessToken, vaultId, payload) {
      const res = await call(`/vaults/${encodeURIComponent(vaultId)}/invites`, {
        method: 'POST',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(payload),
      })
      const body = await readJsonOrThrow<{ invite: CreatedVaultInvite }>(res)
      return body.invite
    },

    async listReceivedVaultInvites(accessToken) {
      const res = await call('/vault-invites', {
        method: 'GET',
        headers: bearerHeaders(accessToken),
      })
      const body = await readJsonOrThrow<{ invites: ReceivedVaultInvite[] }>(res)
      return body.invites
    },

    async acceptVaultInvite(accessToken, vaultId, inviteId, payload) {
      const res = await call(
        `/vaults/${encodeURIComponent(vaultId)}/invites/${encodeURIComponent(inviteId)}/accept`,
        {
          method: 'POST',
          headers: jsonHeaders(accessToken),
          body: JSON.stringify(payload),
        },
      )
      const body = await readJsonOrThrow<{ vault: VaultMembership }>(res)
      return body.vault
    },

    async declineVaultInvite(accessToken, vaultId, inviteId) {
      const res = await call(
        `/vaults/${encodeURIComponent(vaultId)}/invites/${encodeURIComponent(inviteId)}/decline`,
        {
          method: 'POST',
          headers: bearerHeaders(accessToken),
        },
      )
      await readJsonOrThrow<{ ok: boolean }>(res)
    },

    async revokeVaultInvite(accessToken, vaultId, inviteId) {
      const res = await call(
        `/vaults/${encodeURIComponent(vaultId)}/invites/${encodeURIComponent(inviteId)}/revoke`,
        {
          method: 'POST',
          headers: bearerHeaders(accessToken),
        },
      )
      await readJsonOrThrow<{ ok: boolean }>(res)
    },

    async removeVaultMember(accessToken, vaultId, userId, payload) {
      const res = await call(`/vaults/${encodeURIComponent(vaultId)}/members/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        headers: jsonHeaders(accessToken),
        body: JSON.stringify(payload),
      })
      return readJsonOrThrow<RemoveVaultMemberResult>(res)
    },
  }
}
