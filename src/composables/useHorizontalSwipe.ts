/**
 * Uno swipe orizzontale su un elemento: `onLeft` quando il dito va verso sinistra, `onRight` verso destra.
 * Conta solo se è lungo almeno `minDistance` pixel e soprattutto orizzontale (lo spostamento orizzontale supera di
 * `ratio` volte quello verticale), così lo scorrimento verticale della pagina resta libero. Un tocco con più dita
 * non conta. I due gestori vanno su `touchstart` e `touchend` (meglio `.passive`).
 */
export function useHorizontalSwipe(
  handlers: { onLeft: () => void; onRight: () => void },
  { minDistance = 60, ratio = 1.5 }: { minDistance?: number; ratio?: number } = {},
) {
  let touchStart: { x: number; y: number } | null = null

  function onTouchStart(e: TouchEvent) {
    const t0 = e.touches[0]
    touchStart = e.touches.length === 1 && t0 ? { x: t0.clientX, y: t0.clientY } : null
  }

  function onTouchEnd(e: TouchEvent) {
    const t1 = e.changedTouches[0]
    if (!touchStart || !t1) return
    const dx = t1.clientX - touchStart.x
    const dy = t1.clientY - touchStart.y
    touchStart = null
    if (Math.abs(dx) < minDistance || Math.abs(dx) < Math.abs(dy) * ratio) return
    if (dx < 0) handlers.onLeft()
    else handlers.onRight()
  }

  return { onTouchStart, onTouchEnd }
}
