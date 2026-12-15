import { describe, expect, it } from 'vitest'
import { regionContextWindow, type PackWindow } from './packCoords'
import { glideEase, glidedView, viewInFrame } from './regionViewGlide'
import { draggedSelection, editedWindow } from './regionSelectionFrame'

const WINDOW: PackWindow = {
  centerLat: -6.26, centerLon: -80.38, radiusKm: 6816.97, extentKmX: 550, extentKmY: 550, projection: 'azimuthal_equidistant',
}

describe('region view glide', () => {
  it('starts where the map stood, ends on the new frame and eases out', () => {
    const from = { x: -120, y: 40, zoom: 0.25 }
    const to = { x: 0, y: 0, zoom: 1.5 }
    expect(glidedView(from, to, 0)).toEqual(from)
    expect(glidedView(from, to, 1)).toEqual(to)
    // Clamped outside [0, 1].
    expect(glidedView(from, to, -1)).toEqual(from)
    expect(glidedView(from, to, 2)).toEqual(to)
    const half = glidedView(from, to, 0.5)
    // More than half of the way is covered by the first half of the time.
    expect(half.x).toBeGreaterThan(-60)
    expect(half.zoom).toBeGreaterThan(0.875)
    expect(glideEase(0.5)).toBeCloseTo(0.875, 6)
    // The view moves toward the target without overshooting it.
    const steps = Array.from({ length: 21 }, (_, index) => glidedView(from, to, index / 20))
    for (let index = 1; index < steps.length; index++) {
      expect(steps[index].x).toBeGreaterThanOrEqual(steps[index - 1].x)
      expect(steps[index].y).toBeLessThanOrEqual(steps[index - 1].y)
      expect(steps[index].zoom).toBeGreaterThanOrEqual(steps[index - 1].zoom)
    }
  })

  it('carries a view over from the previous selection into the new frame', () => {
    // The old selection's centre seen from the new one is exactly where the drag left it.
    const moved = editedWindow(draggedSelection(550, 550, { mode: 'move' }, 100, 0, 0.5, { min: 45, max: 550 }), WINDOW)
    const frame: PackWindow = { ...WINDOW, centerLat: moved.lat, centerLon: moved.lon }
    const carried = viewInFrame({ x: 0, y: 0, zoom: 0.3, window: WINDOW }, frame)
    expect(carried.zoom).toBe(0.3)
    expect(carried.x).toBeLessThan(-40)
    expect(Math.abs(carried.y)).toBeLessThan(2)
    // The same frame leaves a view untouched.
    const same = viewInFrame({ x: 12, y: -3, zoom: 2, window: WINDOW }, WINDOW)
    expect(same.zoom).toBe(2)
    expect(same.x).toBeCloseTo(12, 6)
    expect(same.y).toBeCloseTo(-3, 6)
    // A three-times-wider surround of the same selection is centred on it too.
    const surround = regionContextWindow(WINDOW)!
    expect(viewInFrame({ x: 0, y: 0, zoom: 0, window: WINDOW }, surround).x).toBeCloseTo(0, 6)
  })
})
