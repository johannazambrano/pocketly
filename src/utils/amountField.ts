import type { Directive } from 'vue'

/** Un importo mentre lo si scrive: cifre, al più un separatore (virgola o punto) e due decimali. */
export function isAmountDraft(value: string): boolean {
  return /^\d*([.,]\d{0,2})?$/.test(value)
}

/**
 * Impedisce di scrivere o incollare in un campo importo ciò che non è un importo: `inputmode="decimal"` sceglie solo la
 * tastiera del telefono, non filtra nulla. Una modifica non valida è rifiutata per intero (mai "ripulita": "1.234,56"
 * diventerebbe un'altra cifra). Ascolta in cattura, così `v-model` legge il valore già ripristinato.
 */
export const vAmountOnly: Directive<HTMLInputElement> = {
  mounted(el) {
    let value = ''
    let start: number | null = null
    let end: number | null = null
    el.addEventListener(
      'beforeinput',
      () => {
        if (!isAmountDraft(el.value)) return
        value = el.value
        start = el.selectionStart
        end = el.selectionEnd
      },
      true,
    )
    el.addEventListener(
      'input',
      () => {
        if (isAmountDraft(el.value)) return
        el.value = value
        el.setSelectionRange(start, end)
      },
      true,
    )
  },
}
