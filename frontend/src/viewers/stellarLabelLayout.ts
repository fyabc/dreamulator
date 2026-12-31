/** All dimensions are CSS pixels in the stellar canvas. */
export interface LabelAnchor {
  x: number
  y: number
  radius: number
  width: number
  height: number
  priority: number
}

interface Rect { left: number; top: number; right: number; bottom: number }

export function overlaps(a: Rect, b: Rect) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
}

/** Place in stable catalog order within each priority, without displacing the stars themselves. */
export function placeLabels<T extends LabelAnchor>(anchors: T[], width: number, height: number) {
  const placements = new Map<T, { dx: number; dy: number }>()
  const obstacles: Rect[] = anchors.map(({ x, y }) => ({
    left: x - 9, right: x + 9, top: y - 9, bottom: y + 9,
  }))
  for (const anchor of [...anchors].sort((a, b) => b.priority - a.priority)) {
    const { x, y, radius, width: w, height: h } = anchor
    const gap = radius + (width < 560 ? 25 : 38)
    const side = x < width / 2 ? -1 : 1
    const offset = w / 2 + 18
    const shifts = [0, side * offset, -side * offset]
    // Prefer short leaders. Stagger only crowded groups, leaving room for the limb.
    for (const dy of [-gap, gap, -gap - h - 14, gap + h + 14]) {
      const top = dy < 0 ? y + dy - h : y + dy
      if (top < 8 || top + h > height - 8) continue
      for (const shift of shifts) {
        const left = Math.max(8, Math.min(width - w - 8, x + shift - w / 2))
        const box = { left, top, right: left + w, bottom: top + h }
        if (box.right > width - 8 || obstacles.some(other => overlaps(box, other))) continue
        obstacles.push({ left: left - 12, top: top - 8, right: box.right + 12, bottom: box.bottom + 8 })
        placements.set(anchor, { dx: left + w / 2 - x, dy })
        break
      }
      if (placements.has(anchor)) break
    }
  }
  return placements
}
