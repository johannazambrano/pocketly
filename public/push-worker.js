/* eslint-disable no-undef */
/**
 * Gestore Web Push importato dal Service Worker di Pocketly.
 * I pacchetti in arrivo sono già decifrati nativamente dal browser (RFC 8291 aes128gcm).
 */

const SHOWN_KEY = 'notifications-shown'

function shownKeyForVault(vaultId) {
  const clean = typeof vaultId === 'string' ? vaultId.trim() : ''
  return clean ? `${SHOWN_KEY}:${clean}` : SHOWN_KEY
}

function markReminderShownInIdb(reminderId, vaultId) {
  if (!reminderId || typeof indexedDB === 'undefined') return Promise.resolve()
  const targetKey = shownKeyForVault(vaultId)
  return new Promise((resolve) => {
    try {
      const openDb = () => {
        const openReq = indexedDB.open('keyval-store')
        openReq.onerror = () => resolve()
        openReq.onsuccess = () => {
          const db = openReq.result
          if (!db.objectStoreNames.contains('keyval')) {
            db.close()
            resolve()
            return
          }
          const tx = db.transaction('keyval', 'readwrite')
          const store = tx.objectStore('keyval')
          const getReq = store.get(targetKey)
          getReq.onsuccess = () => {
            const map = getReq.result && typeof getReq.result === 'object' ? { ...getReq.result } : {}
            map[reminderId] = Date.now()
            store.put(map, targetKey)
          }
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onerror = () => {
            db.close()
            resolve()
          }
        }
      }

      if ('databases' in indexedDB) {
        indexedDB
          .databases()
          .then((dbs) => {
            const exists = (dbs || []).some((db) => db.name === 'keyval-store')
            if (!exists) {
              resolve()
              return
            }
            openDb()
          })
          .catch(() => openDb())
      } else {
        openDb()
      }
    } catch {
      resolve()
    }
  })
}

self.addEventListener('push', (event) => {
  let payload = {
    id: '',
    title: 'Pocketly',
    body: 'Promemoria spesa ricorrente in scadenza',
    tag: 'pocketly-reminder',
    url: '/ricorrenti',
  }

  if (event.data) {
    try {
      const parsed = event.data.json()
      if (parsed && typeof parsed === 'object') {
        payload = { ...payload, ...parsed }
      }
    } catch {
      const text = event.data.text()
      if (text) payload.body = text
    }
  }

  const vaultId = typeof payload.vaultId === 'string' && payload.vaultId.trim() ? payload.vaultId.trim() : null
  const baseTag = payload.tag || payload.id || 'pocketly-reminder'
  const scopedTag = vaultId && !String(baseTag).startsWith(`${vaultId}:`) ? `${vaultId}:${baseTag}` : baseTag
  const safeUrl = safeAppPath(payload.url || (vaultId ? `/ricorrenti?vault=${encodeURIComponent(vaultId)}` : '/ricorrenti'))

  const options = {
    body: payload.body,
    icon: '/pwa-192x192.png',
    // Icona piccola della barra di stato (Android): sagoma bianca su fondo trasparente, il sistema usa solo la forma.
    badge: '/badge-96x96.png',
    tag: scopedTag,
    data: { url: safeUrl, ...(vaultId ? { vaultId } : {}) },
  }

  event.waitUntil(
    Promise.all([
      markReminderShownInIdb(payload.id, vaultId),
      self.registration.showNotification(payload.title, options),
    ]),
  )
})

/**
 * Il percorso da aprire al tocco, solo dentro l'app (PKT-14): un indirizzo assoluto o che comincia con `//` o `/\`
 * porterebbe su un altro sito, quindi si torna a `/ricorrenti`.
 */
function safeAppPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/ricorrenti'
  const url = new URL(value, self.location.origin)
  return url.origin === self.location.origin ? url.pathname + url.search + url.hash : '/ricorrenti'
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const rawData = event.notification.data && typeof event.notification.data === 'object' ? event.notification.data : {}
  const targetPath = safeAppPath(rawData.url)
  const vaultId = typeof rawData.vaultId === 'string' && rawData.vaultId.trim() ? rawData.vaultId.trim() : null
  const fullUrl = new URL(targetPath, self.location.origin).href

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      const targetClient = clientList.find((c) => c.focused) || clientList[0]
      if (targetClient && 'focus' in targetClient) {
        targetClient.postMessage({
          type: 'POCKETLY_NAVIGATE',
          url: targetPath,
          ...(vaultId ? { vaultId } : {}),
        })
        return targetClient.focus()
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(fullUrl)
      }
      return undefined
    }),
  )
})

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((clientList) => {
      for (const client of clientList) {
        client.postMessage({ type: 'POCKETLY_PUSH_SUBSCRIPTION_CHANGED' })
      }
    }),
  )
})
