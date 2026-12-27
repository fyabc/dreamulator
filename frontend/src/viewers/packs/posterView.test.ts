import { describe, expect, it } from 'vitest'
import { initialView, labelVisible, posterCamera } from './posterView'

const bay = { centerLat: .55, centerLon: 21.73, radiusKm: 6816.97, extentKmX: 440, extentKmY: 440 }

describe('oblique relief camera', () => {
  it('keeps the corners, summit and cut edges in frame for rotated and narrow crops', () => {
    for (const turn of [-180, -129, 0, 9, 90, 173]) {
      for (const tilt of [12, 29, 75]) {
        for (const [x, y] of [[440, 440], [550, 45], [45, 550]]) {
          const camera = posterCamera({ ...bay, extentKmX: x, extentKmY: y },
            { ...initialView, exaggeration: 20, turn, tilt }, -100, 6000)
          for (const a of [-x/2, x/2]) for (const b of [-y/2, y/2]) for (const z of [camera.floor, 120]) {
            const p = camera.project(a, b, z)
            expect(p.x).toBeGreaterThan(250)
            expect(p.x).toBeLessThan(1880)
            expect(p.y).toBeGreaterThan(130)
            expect(p.y).toBeLessThan(980)
          }
        }
      }
    }
  })

  it('scales only height and masks a town behind a ridge', () => {
    const view = { ...initialView, turn: 0, tilt: 30 }
    const frame = { ...bay, extentKmX: 5, extentKmY: 5 }
    const { front, project } = posterCamera(frame, view, 0, 500)
    expect(project(0, 1, 0).y).toBeLessThan(project(0, 0, 0).y)
    expect(project(1, 0, 0).x).toBeGreaterThan(project(0, 0, 0).x)
    const heights = new Float32Array(25)
    heights[12] = 500
    expect(labelVisible(2.5, .5, 0, frame, front, .01, heights, 5, 5)).toBe(false)
    expect(labelVisible(2.5, .5, 0, frame, front, .001, heights, 5, 5)).toBe(true)
    expect(heights[12]).toBe(500)
  })
})
