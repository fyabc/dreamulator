import { windSpeedScale } from '../../viewers/map/scalarLayers'

// CSS pixels. Only the exposed shaft encodes speed, so even a light breeze
// has a legible head at the same scale in both projections.
export const HEAD_DEPTH = 6
export const HEAD_HALF_WIDTH = 3.5
const MAX_SHAFT = 26

export function windArrowLength(speed: number): number {
  if (!Number.isFinite(speed) || speed < 1e-9) return 0
  return HEAD_DEPTH + MAX_SHAFT * Math.min(1, speed / windSpeedScale.max)
}

/** One pass in sample order. Keep each accepted arrow on its own grid point. */
export class WindArrowSpacing {
  private readonly placed: { x: number; y: number; radius: number }[] = []

  accept(x: number, y: number, length: number): boolean {
    const radius = Math.max(14, length / 2 + 3)
    for (const other of this.placed) {
      const gap = radius + other.radius
      const dx = x - other.x
      if (Math.abs(dx) >= gap) continue
      const dy = y - other.y
      if (dx * dx + dy * dy < gap * gap) return false
    }
    this.placed.push({ x, y, radius })
    return true
  }
}
