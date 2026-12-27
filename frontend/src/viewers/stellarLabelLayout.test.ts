import { describe, expect, it } from 'vitest'
import { placeLabels, type LabelAnchor } from './stellarLabelLayout'

function anchor(x: number, y: number, priority = 0): LabelAnchor {
  return { x, y, priority, width: 66, height: 19, radius: 2 }
}

describe('stellar name placement', () => {
  it('separates a compact group, keeping each name in the viewport', () => {
    const bodies = [anchor(160, 190, 1), anchor(161, 191), anchor(155, 192), anchor(10, 12)]
    const labels = placeLabels(bodies, 320, 400)
    expect(labels.size).toBe(bodies.length)
    const boxes = [...labels].map(([body, { dx, dy }]) => {
      const left = body.x + dx - body.width / 2
      const top = body.y + dy - (dy < 0 ? body.height : 0)
      return { left, top, right: left + body.width, bottom: top + body.height }
    })
    for (const box of boxes) {
      expect(box.left).toBeGreaterThanOrEqual(8)
      expect(box.top).toBeGreaterThanOrEqual(8)
      expect(box.right).toBeLessThanOrEqual(312)
      expect(box.bottom).toBeLessThanOrEqual(392)
      for (const b of boxes) {
        if (box === b) continue
        expect(box.right <= b.left || box.left >= b.right || box.top >= b.bottom || box.bottom <= b.top).toBe(true)
      }
    }
  })

  it('reserves the last available slot for the selection, then a star', () => {
    const planet = anchor(60, 60)
    const star = anchor(60, 60, 1)
    const chosen = anchor(60, 60, 2)
    expect([...placeLabels([planet, star, chosen], 120, 88).keys()]).toEqual([chosen])
    expect([...placeLabels([planet, star], 120, 88).keys()]).toEqual([star])
  })

  it('uses the lower limb when the upper limb is close to the top edge', () => {
    const body = { ...anchor(200, 80), radius: 65 }
    expect(placeLabels([body], 400, 350).get(body)?.dy).toBeGreaterThan(body.radius)
  })
})
