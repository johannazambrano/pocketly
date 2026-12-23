/**
 * Chiamate agli endpoint `/api/push/*` del server (`server/main.py`).
 * Tutti i payload delle notifiche viaggiano già cifrati secondo RFC 8291 (`aes128gcm`).
 */
import { createHttpClient, HttpForbiddenError, HttpGoneError, HttpUnreachableError, type HttpCall } from '@/services/http'

const call = createHttpClient({ baseUrl: '/api/push' })

export interface PushDevicePublicInfo {
  deviceId: string
  p256dh: string
  auth: string
  /** Preferenze del dispositivo: le notifiche per lui si compongono così, chiunque le pianifichi. */
  discreet?: boolean
  locale?: string
}

export interface PushServerConfig {
  vapidPublicKey: string
  devices: PushDevicePublicInfo[]
}

export interface PushSubscriptionRegistration {
  deviceId: string
  endpoint: string
  p256dh: string
  auth: string
  discreet?: boolean
  locale?: string
}

export interface EncryptedScheduledPushItem {
  id: string
  deviceId: string
  /** Timestamp UTC in secondi. */
  fireAt: number
  /** Pacchetto RFC 8291 (`aes128gcm`) codificato in base64. */
  payload: string
}

export interface PushApi {
  getConfig(): Promise<PushServerConfig>
  putSubscription(sub: PushSubscriptionRegistration): Promise<void>
  deleteSubscription(deviceId: string): Promise<void>
  putSchedule(items: EncryptedScheduledPushItem[]): Promise<{ scheduled: number }>
  /** `reason` e `service` arrivano solo se il servizio push ha rifiutato l'invio o non era raggiungibile. */
  sendTest(deviceId: string, payload: string): Promise<{ status: number; reason?: string; service?: string }>
}

function buildPushApi(callFn: HttpCall, prefix: string, baseHeaders: Record<string, string>): PushApi {
  const jsonHeaders = { ...baseHeaders, 'Content-Type': 'application/json' }

  const checkResponse = (res: Response) => {
    if (res.status === 403) throw new HttpForbiddenError('vault access denied')
    if (res.status === 410) throw new HttpGoneError('legacy push retired')
    if (!res.ok) throw new HttpUnreachableError(`status ${res.status}`)
  }

  return {
    async getConfig() {
      const res = await callFn(`${prefix}/config`, { method: 'GET', headers: baseHeaders })
      checkResponse(res)
      return (await res.json()) as PushServerConfig
    },

    async putSubscription(sub) {
      const res = await callFn(`${prefix}/subscription`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify(sub),
      })
      checkResponse(res)
    },

    async deleteSubscription(deviceId) {
      const res = await callFn(`${prefix}/subscription`, {
        method: 'DELETE',
        headers: jsonHeaders,
        body: JSON.stringify({ deviceId }),
      })
      checkResponse(res)
    },

    async putSchedule(items) {
      const res = await callFn(`${prefix}/schedule`, {
        method: 'PUT',
        headers: jsonHeaders,
        body: JSON.stringify({ items }),
      })
      checkResponse(res)
      return (await res.json()) as { scheduled: number }
    },

    async sendTest(deviceId, payload) {
      const res = await callFn(`${prefix}/test`, {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ deviceId, payload }),
      })
      checkResponse(res)
      return (await res.json()) as { status: number; reason?: string; service?: string }
    },
  }
}

export function createPushApi(serverKey: string): PushApi {
  return buildPushApi(call, '', { Authorization: `Bearer ${serverKey}` })
}

export function createVaultPushApi(vaultId: string, authCall: HttpCall): PushApi {
  return buildPushApi(authCall, `/vaults/${encodeURIComponent(vaultId)}/push`, {})
}
