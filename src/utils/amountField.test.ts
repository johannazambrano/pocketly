import { describe, expect, it } from 'vitest'
import { isAmountDraft, vAmountOnly } from './amountField'

/** Un campo finto: i test girano senza DOM. */
class FakeInput extends EventTarget {
  value = ''
  selectionStart = 0
  selectionEnd = 0
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start
    this.selectionEnd = end
  }
  type(next: string) {
    this.dispatchEvent(new Event('beforeinput'))
    this.value = next
    this.dispatchEvent(new Event('input'))
  }
}

function field(initial = '') {
  const el = new FakeInput()
  el.value = initial
  const mounted = vAmountOnly as unknown as { mounted: (el: unknown) => void }
  mounted.mounted(el)
  return el
}

describe('campo importo', () => {
  it.each(['', '0', '12', '12,', '12,5', '12.50', ',5'])('accetta "%s"', (value) => {
    expect(isAmountDraft(value)).toBe(true)
  })

  it.each(['a', '12a', '-5', '+5', '1e3', '12,5,0', '1.234,56', '12,505', '€ 12', ' 12'])('rifiuta "%s"', (value) => {
    expect(isAmountDraft(value)).toBe(false)
  })

  it('annulla per intero una modifica non valida', () => {
    const el = field('12,50')
    el.type('12,50a')
    expect(el.value).toBe('12,50')
    el.type('1.234,56')
    expect(el.value).toBe('12,50')
    el.type('13')
    expect(el.value).toBe('13')
  })
})
