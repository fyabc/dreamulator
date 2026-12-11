import { describe, expect, it } from 'vitest'
import { computeRegionWindowForZoom, createOvershootDetector } from './crossScaleZoom'

describe('createOvershootDetector', () => {
  it('tracks progress and triggers only after cumulative overshoot reaches the threshold', () => {
    const detector = createOvershootDetector({ threshold: 240, resetMs: 600, cooldownMs: 800 })
    expect(detector.push(120, 1000)).toEqual({ triggered: false, progress: 0.5 })
    expect(detector.push(60, 1100)).toEqual({ triggered: false, progress: 0.75 })
    expect(detector.push(60, 1200)).toEqual({ triggered: true, progress: 1 })
    // Cooldown suppresses immediate re-trigger.
    expect(detector.push(300, 1500)).toEqual({ triggered: false, progress: 0 })
    // After cooldown expires it can trigger again.
    expect(detector.push(240, 2100)).toEqual({ triggered: true, progress: 1 })
  })

  it('resets accumulated delta after a pause or explicit reset', () => {
    const detector = createOvershootDetector({ threshold: 240, resetMs: 500, cooldownMs: 800 })
    expect(detector.push(180, 1000)).toEqual({ triggered: false, progress: 0.75 })
    // Pause > resetMs resets accumulation.
    expect(detector.push(180, 1700)).toEqual({ triggered: false, progress: 0.75 })
    expect(detector.push(80, 1800)).toEqual({ triggered: true, progress: 1 })

    expect(detector.push(200, 3000).triggered).toBe(false)
    detector.reset()
    expect(detector.progress()).toBe(0)
    expect(detector.push(100, 3100).triggered).toBe(false)
  })
})

describe('computeRegionWindowForZoom', () => {
  it('lands inside the widest window local refinement accepts, for Earth and a larger planet', () => {
    expect(computeRegionWindowForZoom({ lon: 116.404, lat: 39.915 }, 6371, 20))
      .toEqual({ lat: 39.92, lon: 116.4, spanKm: 550 })
    expect(computeRegionWindowForZoom({ lon: -80.38, lat: -6.26 }, 6816.97, 20).spanKm).toBe(550)
    // A deeper zoom keeps the field it would show when that is narrower.
    expect(computeRegionWindowForZoom({ lon: 0, lat: 0 }, 6371, 60).spanKm).toBe(330)
  })

  it('clamps latitude, wraps longitude, and respects smaller body radii', () => {
    const win = computeRegionWindowForZoom({ lon: 200, lat: 89 }, 500, 20)
    expect(win.lat).toBe(85)
    expect(win.lon).toBe(-160)
    expect(win.spanKm).toBe(200)
  })
})
