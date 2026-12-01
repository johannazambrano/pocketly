/**
 * Trasporto HTTP verso il server personale (`server/main.py`), servito da nginx sotto /api/ sullo stesso indirizzo
 * dell'app. Usato dalla sincronizzazione (`sync/api.ts`) e dalle notifiche (`notifications/api.ts`).
 */

const DEFAULT_TIMEOUT_MS = 15_000

/** Chiave di accesso al server sbagliata (401). */
export class HttpAuthError extends Error {
  constructor() {
    super('invalid sync key')
    this.name = 'HttpAuthError'
  }
}

/** Troppi tentativi con la chiave sbagliata: il server si è bloccato per un po' (429). */
export class HttpBlockedError extends Error {
  constructor() {
    super('too many attempts')
    this.name = 'HttpBlockedError'
  }
}

/** Server non raggiungibile o risposta inattesa. */
export class HttpUnreachableError extends Error {
  constructor(reason: string) {
    super(`sync server unreachable: ${reason}`)
    this.name = 'HttpUnreachableError'
  }
}

/** Permessi insufficienti (403). */
export class HttpForbiddenError extends Error {
  constructor(message = 'forbidden') {
    super(message)
    this.name = 'HttpForbiddenError'
  }
}

/** Endpoint legacy dismesso dopo il passaggio agli account (410 Gone). */
export class HttpGoneError extends Error {
  constructor(message = 'endpoint retired') {
    super(message)
    this.name = 'HttpGoneError'
  }
}

/** Errore applicativo HTTP strutturato (es. 400, 404, 409). */
export class HttpApiError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'HttpApiError'
    this.status = status
    this.code = code
  }
}

export type HttpCall = (path: string, init: RequestInit) => Promise<Response>

export interface HttpClientOptions {
  baseUrl: string
  timeoutMs?: number
  credentials?: RequestCredentials
  defaultHeaders?: Record<string, string>
}

function mergeHeaders(
  defaults: Record<string, string> | undefined,
  extra: HeadersInit | undefined,
): HeadersInit | undefined {
  if (!defaults) return extra
  const merged = new Headers(defaults)
  if (extra) {
    new Headers(extra).forEach((value, key) => merged.set(key, value))
  }
  return merged
}

/**
 * Restituisce una funzione che chiama `baseUrl + path` con tempo massimo, senza cache del browser, e traduce
 * 401, 429 ed errori di rete negli errori qui sopra. Gli altri stati arrivano a chi chiama.
 */
export function createHttpClient({
  baseUrl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  credentials,
  defaultHeaders,
}: HttpClientOptions): HttpCall {
  return async (path, init) => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const headers = mergeHeaders(defaultHeaders, init.headers)
      const res = await fetch(baseUrl + path, {
        ...init,
        headers,
        credentials: init.credentials ?? credentials,
        signal: ctrl.signal,
        cache: 'no-store',
      })
      if (res.status === 401) throw new HttpAuthError()
      if (res.status === 429) throw new HttpBlockedError()
      return res
    } catch (e) {
      if (e instanceof HttpAuthError || e instanceof HttpBlockedError) throw e
      throw new HttpUnreachableError(e instanceof Error ? e.message : String(e))
    } finally {
      clearTimeout(timer)
    }
  }
}

export interface AuthenticatedHttpClientOptions {
  baseUrl: string
  timeoutMs?: number
  getAccessToken: () => Promise<string | null> | string | null
  refreshAccessToken: () => Promise<string | null>
}

/**
 * Trasporto Bearer con refresh trasparente su 401 (un solo tentativo) e comportamento offline-first:
 * se `navigator.onLine === false`, non invia richieste né tenta il refresh della sessione.
 */
export function createAuthenticatedHttpClient({
  baseUrl,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  getAccessToken,
  refreshAccessToken,
}: AuthenticatedHttpClientOptions): HttpCall {
  const client = createHttpClient({ baseUrl, timeoutMs, credentials: 'same-origin' })

  async function callWithToken(path: string, init: RequestInit, token: string): Promise<Response> {
    const headers = mergeHeaders({ Authorization: `Bearer ${token}` }, init.headers)
    return client(path, { ...init, headers })
  }

  return async (path, init) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new HttpUnreachableError('offline')
    }
    let token = await getAccessToken()
    if (!token) {
      token = await refreshAccessToken()
      if (!token) throw new HttpAuthError()
    }
    try {
      return await callWithToken(path, init, token)
    } catch (e) {
      if (!(e instanceof HttpAuthError)) throw e
      const nextToken = await refreshAccessToken()
      if (!nextToken) throw e
      return callWithToken(path, init, nextToken)
    }
  }
}
