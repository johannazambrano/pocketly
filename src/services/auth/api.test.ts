import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAuthenticatedHttpClient,
  HttpApiError,
  HttpAuthError,
  HttpBlockedError,
  HttpForbiddenError,
  HttpGoneError,
  HttpUnreachableError,
} from '@/services/http'
import { createAuthApi } from './api'

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

describe('auth/api e trasporto autenticato', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('invia X-Pocketly-Client: 1 e credentials same-origin verso gli endpoint auth', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/health') {
        return jsonResponse({ service: 'pocketly-sync', api: 2, authMode: 'accounts' })
      }
      if (url === '/api/auth/params') {
        return jsonResponse({ kdf: 'PBKDF2-SHA256', iterations: 600_000, salt: 'c2FsdA==' })
      }
      if (url === '/api/auth/refresh') {
        return jsonResponse({
          accessToken: 'tok-2',
          expiresIn: 900,
          sessionId: 'sess-1',
          user: {
            id: 'u1',
            username: 'jonny',
            role: 'admin',
            kdfSalt: 'c2FsdA==',
            kdfIterations: 600_000,
            publicKey: 'pub',
            encryptedPrivateKey: 'priv',
          },
          vaults: [],
        })
      }
      if (url === '/api/sessions') {
        return jsonResponse({ sessions: [] })
      }
      throw new Error(`unexpected ${url} ${init?.method}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const api = createAuthApi()
    const health = await api.getHealth()
    expect(health).toEqual({ available: true, api: 2, authMode: 'accounts' })

    const params = await api.getKdfParams('jonny')
    expect(params.iterations).toBe(600_000)

    const refreshed = await api.refresh()
    expect(refreshed.accessToken).toBe('tok-2')

    const sessions = await api.listSessions('tok-2')
    expect(sessions).toEqual([])

    const refreshCall = fetchMock.mock.calls.find(([url]) => url === '/api/auth/refresh')
    expect(refreshCall?.[1]?.credentials).toBe('same-origin')
    expect(new Headers(refreshCall?.[1]?.headers).get('X-Pocketly-Client')).toBe('1')
  })

  it('traduce 403, 410, 429 e 400/409 strutturati negli errori dedicati', async () => {
    const statuses: Array<[number, unknown, new (...args: never[]) => Error]> = [
      [403, { error: 'admin required' }, HttpForbiddenError],
      [410, { error: 'legacy sync retired' }, HttpGoneError],
      [429, { error: 'slow down' }, HttpBlockedError],
      [409, { error: 'username already exists', code: 'username_taken' }, HttpApiError],
    ]

    for (const [status, body, ErrClass] of statuses) {
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(body, status)))
      const api = createAuthApi()
      await expect(api.getKdfParams('jonny')).rejects.toBeInstanceOf(ErrClass)
    }
  })

  it('esegue refresh trasparente su 401 una sola volta e fallisce subito offline senza chiamare refresh', async () => {
    let token = 'expired-tok'
    const refreshSpy = vi.fn(async () => {
      token = 'fresh-tok'
      return token
    })
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('Authorization')
      if (auth === 'Bearer expired-tok') {
        return jsonResponse({ error: 'unauthorized' }, 401)
      }
      return jsonResponse({ ok: true }, 200)
    })
    vi.stubGlobal('fetch', fetchMock)

    const authCall = createAuthenticatedHttpClient({
      baseUrl: '/api',
      getAccessToken: () => token,
      refreshAccessToken: refreshSpy,
    })

    const res = await authCall('/vaults/v1/sync', { method: 'GET' })
    expect(res.status).toBe(200)
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Se anche il secondo tentativo torna 401, non va in loop infinito
    fetchMock.mockImplementation(async () => jsonResponse({ error: 'still unauthorized' }, 401))
    await expect(authCall('/vaults/v1/sync', { method: 'GET' })).rejects.toBeInstanceOf(HttpAuthError)
    expect(refreshSpy).toHaveBeenCalledTimes(2)

    // Modalità offline: non chiama fetch né refreshAccessToken
    vi.stubGlobal('navigator', { onLine: false })
    refreshSpy.mockClear()
    fetchMock.mockClear()
    await expect(authCall('/vaults/v1/sync', { method: 'GET' })).rejects.toBeInstanceOf(HttpUnreachableError)
    expect(refreshSpy).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
