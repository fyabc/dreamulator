import { describe, expect, it } from 'vitest'
import { kmToLonLat, pictureBounds, regionContextWindow, sameWindow, type PackWindow } from './packCoords'
import { describeSelection, draggedSelection, editedWindow, frameMetrics } from './regionSelectionFrame'

const WINDOW: PackWindow = {
  centerLat: -6.26, centerLon: -80.38, radiusKm: 6816.97, extentKmX: 550, extentKmY: 550, projection: 'azimuthal_equidistant',
}
const limits = { min: 45, max: 550 }

describe('selection frame geometry', () => {
  it('moves the centre with a border drag and keeps the width', () => {
    // 100 screen pixels east at 0.5 km per pixel is 50 km east; screen y grows southward.
    const moved = draggedSelection(550, { mode: 'move' }, 100, -40, 0.5, limits)
    expect(moved).toEqual({ x: 50, y: 20, spanKm: 550 })
    const next = editedWindow(moved, WINDOW)
    expect(next).toEqual({ lat: Math.round(next.lat * 100) / 100, lon: Math.round(next.lon * 100) / 100, spanKm: 550 })
    const centre = kmToLonLat(50, 20, WINDOW)
    expect(next.lat).toBeCloseTo(centre.lat, 1)
    expect(next.lon).toBeCloseTo(centre.lon, 1)
    expect(next.lon).toBeGreaterThan(WINDOW.centerLon)
    expect(describeSelection(moved, WINDOW)).toMatch(/°.*· 550 km$/)
  })

  it('sets the width with a corner drag, around the same centre and within the limits', () => {
    // A corner starts 300 px from the centre; dragging it 100 px further out widens the square by 100 km.
    expect(draggedSelection(300, { mode: 'resize', corner: [1, 1] }, 100, -100, 0.5, limits))
      .toEqual({ x: 0, y: 0, spanKm: 400 })
    // The width stops at the largest selection the local refinement accepts.
    expect(draggedSelection(300, { mode: 'resize', corner: [-1, -1] }, -900, 900, 0.5, limits).spanKm).toBe(550)
    // Dragging the south-east corner inwards shrinks the square.
    expect(draggedSelection(550, { mode: 'resize', corner: [1, -1] }, -480, -480, 0.5, limits).spanKm).toBe(70)
    // … down to the smallest one.
    expect(draggedSelection(550, { mode: 'resize', corner: [1, -1] }, -560, -560, 0.5, limits).spanKm).toBe(45)
    // A corner drag takes the larger of the two axes, so the selection stays square.
    expect(draggedSelection(300, { mode: 'resize', corner: [1, 1] }, 0, -200, 0.5, limits).spanKm).toBe(500)
  })
})

describe('frame sizes', () => {
  it('gives a touch pointer larger grab targets, keeping the extra size invisible', () => {
    const mouse = frameMetrics(false)
    const touch = frameMetrics(true)
    for (const key of ['edge', 'hit', 'dot', 'label'] as const) expect(touch[key]).toBeGreaterThan(mouse[key])
    // A corner is grabbed over a square larger than the one that is drawn.
    expect(mouse.hit).toBeGreaterThan(mouse.dot)
    expect(touch.hit).toBeGreaterThan(touch.dot)
  })
})

describe('picture bounds', () => {
  it('places a picture of the current selection on the selection itself', () => {
    const [southWest, northEast] = pictureBounds(WINDOW, WINDOW)
    expect(southWest).toEqual([-275, -275])
    expect(northEast).toEqual([275, 275])
    expect(sameWindow(WINDOW, WINDOW)).toBe(true)
    expect(sameWindow(WINDOW, { ...WINDOW, centerLon: -80 })).toBe(false)
    expect(sameWindow(WINDOW, { ...WINDOW, extentKmX: 551 })).toBe(false)
  })

  it('moves a picture kept from an earlier selection by the distance between the centres', () => {
    const frame: PackWindow = { ...WINDOW, centerLon: -75 }
    const [southWest, northEast] = pictureBounds(WINDOW, frame)
    // The old centre now lies about 5° west of the new one.
    expect(southWest[1]).toBeLessThan(-275 - 400)
    expect(northEast[1] - southWest[1]).toBeCloseTo(550, 6)
    // … and only a few kilometres off the same parallel, which is not a great circle.
    expect(Math.abs(southWest[0] + 275)).toBeLessThan(5)
    // A three-times-wider surround keeps its size.
    const surround = regionContextWindow(WINDOW)!
    const [outerSouthWest, outerNorthEast] = pictureBounds(surround, WINDOW)
    expect(outerNorthEast[1] - outerSouthWest[1]).toBeCloseTo(1650, 6)
  })
})
