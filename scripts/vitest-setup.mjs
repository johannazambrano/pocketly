/**
 * Node 20 non ha il globale `navigator` (arriva con Node 21): senza, i moduli che lo leggono non si caricano nei test.
 * Qui si imita quello minimo delle versioni successive; i singoli test lo sostituiscono con `vi.stubGlobal`.
 */
if (typeof globalThis.navigator === 'undefined') {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'Node.js', language: 'en-US' },
    configurable: true,
    enumerable: true,
    writable: true,
  })
}
