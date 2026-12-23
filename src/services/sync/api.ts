/** Chiamate al server di sincronizzazione (`server/main.py`) attraverso il trasporto comune `services/http.ts`. */
import type { AuthMode, ServerHealthInfo } from '@/services/auth/api'
import type { EncryptedSyncPayload } from '@/services/backupCrypto'
import { HttpApiError, createHttpClient, HttpForbiddenError, HttpGoneError, HttpUnreachableError, type HttpCall } from '@/services/http'

const call = createHttpClient({ baseUrl: '/api' })

export type PullResult = { changed: false } | { changed: true; version: number; payload: EncryptedSyncPayload | null }
export type PushResult = { saved: true; version: number } | { saved: false; version: number }

export interface SyncApi {
  pull(knownVersion: number | null): Promise<PullResult>
  push(baseVersion: number, payload: EncryptedSyncPayload): Promise<PushResult>
}

/**
 * Il server c'è? Su Vercel /api/health restituisce la pagina dell'app (stato 200), quindi si controlla
 * il contenuto e non solo lo stato.
 */
export async function getSyncServerInfo(): Promise<ServerHealthInfo> {
  try {
    const res = await call('/health', { method: 'GET' })
    if (!res.ok) return { available: false, api: 0, authMode: 'legacy' }
    const body = (await res.json()) as { service?: unknown; api?: unknown; authMode?: unknown }
    if (body.service !== 'pocketly-sync') return { available: false, api: 0, authMode: 'legacy' }
    const authMode: AuthMode = body.authMode === 'accounts' ? 'accounts' : 'legacy'
    return {
      available: true,
      api: typeof body.api === 'number' ? body.api : 1,
      authMode,
    }
  } catch {
    return { available: false, api: 0, authMode: 'legacy' }
  }
}

export async function isSyncServerAvailable(): Promise<boolean> {
  return (await getSyncServerInfo()).available
}

export function createSyncApi(serverKey: string): SyncApi {
  const auth = { Authorization: `Bearer ${serverKey}` }
  return {
    async pull(knownVersion) {
      const headers: Record<string, string> = { ...auth }
      if (knownVersion !== null) headers['If-None-Match'] = `"${knownVersion}"`
      const res = await call('/sync', { method: 'GET', headers })
      if (res.status === 304) return { changed: false }
      if (res.status === 410) throw new HttpGoneError('legacy sync retired')
      if (!res.ok) throw new HttpUnreachableError(`status ${res.status}`)
      const body = (await res.json()) as { version: number; payload: EncryptedSyncPayload | null }
      return { changed: true, version: body.version, payload: body.payload }
    },
    async push(baseVersion, payload) {
      const res = await call('/sync', {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion, payload }),
      })
      if (res.status === 410) throw new HttpGoneError('legacy sync retired')
      if (res.status !== 200 && res.status !== 409) throw new HttpUnreachableError(`status ${res.status}`)
      const body = (await res.json()) as { version: number }
      return { saved: res.status === 200, version: body.version }
    },
  }
}

/** La `vaultDEK` in uso è di prima di una rotazione: serve la nuova, non un altro tentativo. */
export const vaultKeyRotatedError = () => new HttpApiError(409, 'vault key version mismatch', 'key_version_mismatch')

export function createVaultSyncApi(vaultId: string, authCall: HttpCall): SyncApi {
  const basePath = `/vaults/${encodeURIComponent(vaultId)}/sync`
  return {
    async pull(knownVersion) {
      const headers: Record<string, string> = {}
      if (knownVersion !== null) headers['If-None-Match'] = `"${knownVersion}"`
      const res = await authCall(basePath, { method: 'GET', headers })
      if (res.status === 304) return { changed: false }
      if (res.status === 403) throw new HttpForbiddenError('vault access denied')
      if (res.status === 410) throw new HttpGoneError('endpoint retired')
      if (!res.ok) throw new HttpUnreachableError(`status ${res.status}`)
      const body = (await res.json()) as { version: number; payload: EncryptedSyncPayload | null }
      return { changed: true, version: body.version, payload: body.payload }
    },
    async push(baseVersion, payload) {
      const res = await authCall(basePath, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseVersion, payload }),
      })
      if (res.status === 403) throw new HttpForbiddenError('vault access denied')
      if (res.status === 410) throw new HttpGoneError('endpoint retired')
      if (res.status !== 200 && res.status !== 409) throw new HttpUnreachableError(`status ${res.status}`)
      const body = (await res.json()) as { version: number; error?: string }
      if (body.error === 'key_version_mismatch') throw vaultKeyRotatedError()
      return { saved: res.status === 200, version: body.version }
    },
  }
}
