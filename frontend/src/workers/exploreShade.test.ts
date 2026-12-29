import { expect, it } from 'vitest'
import { shadeTile } from './exploreShade'

it('keeps dry depressions below sea level out of the wet shoreline band', () => {
  const pixel = (height: number) => {
    const f = new Float32Array(1)
    const d = new Float64Array(1)
    return shadeTile({
      width: 1, height: 1, finalM: Float32Array.of(height),
      landMask: Uint8Array.of(1), lake: new Uint8Array(1), biomeRgb: null,
      seaLevelM: 0, iceBlend: 0, iceM: f, slope: f, snow: f, density: d,
      footprint: 1, lonCol: d, lonKmScale: d, latKm: d,
      aoGrid: null, aoU: null, aoV: d,
    }).rgba
  }
  const dry = pixel(-12)
  expect(Math.min(...dry.slice(0, 3))).toBeGreaterThan(0)
  expect(dry).toEqual(pixel(-20))
})
