import { describe, expect, it, vi } from 'vitest'
import { useHorizontalSwipe } from './useHorizontalSwipe'

type Point = { clientX: number; clientY: number }
const start = (...touches: Point[]) => ({ touches }) as unknown as TouchEvent
const end = (p: Point) => ({ changedTouches: [p] }) as unknown as TouchEvent

function setup() {
  const onLeft = vi.fn()
  const onRight = vi.fn()
  return { onLeft, onRight, ...useHorizontalSwipe({ onLeft, onRight }) }
}

describe('useHorizontalSwipe', () => {
  it('dito verso sinistra: onLeft; verso destra: onRight', () => {
    const s = setup()
    s.onTouchStart(start({ clientX: 200, clientY: 100 }))
    s.onTouchEnd(end({ clientX: 100, clientY: 110 }))
    expect(s.onLeft).toHaveBeenCalledOnce()

    s.onTouchStart(start({ clientX: 100, clientY: 100 }))
    s.onTouchEnd(end({ clientX: 200, clientY: 90 }))
    expect(s.onRight).toHaveBeenCalledOnce()
  })

  it('sotto i 60px non conta', () => {
    const s = setup()
    s.onTouchStart(start({ clientX: 100, clientY: 100 }))
    s.onTouchEnd(end({ clientX: 141, clientY: 100 }))
    expect(s.onLeft).not.toHaveBeenCalled()
    expect(s.onRight).not.toHaveBeenCalled()
  })

  it('uno scorrimento soprattutto verticale non conta', () => {
    const s = setup()
    s.onTouchStart(start({ clientX: 100, clientY: 100 }))
    // 80 in orizzontale, 60 in verticale: 80 < 60 × 1,5
    s.onTouchEnd(end({ clientX: 180, clientY: 160 }))
    expect(s.onRight).not.toHaveBeenCalled()
  })

  it('con due dita non conta', () => {
    const s = setup()
    s.onTouchStart(start({ clientX: 200, clientY: 100 }, { clientX: 220, clientY: 100 }))
    s.onTouchEnd(end({ clientX: 50, clientY: 100 }))
    expect(s.onLeft).not.toHaveBeenCalled()
  })

  it('una fine senza inizio non conta, e ogni swipe conta una volta', () => {
    const s = setup()
    s.onTouchEnd(end({ clientX: 50, clientY: 100 }))
    s.onTouchStart(start({ clientX: 200, clientY: 100 }))
    s.onTouchEnd(end({ clientX: 50, clientY: 100 }))
    s.onTouchEnd(end({ clientX: 0, clientY: 100 }))
    expect(s.onLeft).toHaveBeenCalledOnce()
  })
})
