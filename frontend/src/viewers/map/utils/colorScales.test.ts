import { describe, expect, it } from 'vitest'
import { generateAdaptiveTerrainScale, terrainBinIndex } from './colorScales'
import { makeTerrainColor } from './terrainColor'

const MIN = -7210
const MAX = 5850
const SEA = 0

describe('sea-pinned terrain bins', () => {
  it('keeps sub-bin near-sea heights on their own side', () => {
    const lut = generateAdaptiveTerrainScale(MIN, MAX, SEA)
    const bins = lut.length / 4 - 1
    const below = terrainBinIndex(-0.4, MIN, MAX, SEA, bins)
    const at = terrainBinIndex(0, MIN, MAX, SEA, bins)
    const above = terrainBinIndex(0.4, MIN, MAX, SEA, bins)
    expect(below).toBeLessThan(at)
    expect(at).toBeLessThanOrEqual(above)
    const color = (i: number) => [lut[i * 4], lut[i * 4 + 1], lut[i * 4 + 2]]
    const seaColor = color(below)
    const landColor = color(at)
    expect(seaColor[2]).toBeGreaterThan(seaColor[1]) // ocean blue
    expect(landColor[1]).toBeGreaterThan(landColor[2]) // land green/beach
  })

  it('makeTerrainColor paints -0.4 m ocean blue and dry basin land', () => {
    const paint = makeTerrainColor(MIN, MAX, SEA, 0.5)
    const ocean = paint(-0.4, true)
    const dry = paint(-0.4, false)
    expect(ocean[2]).toBeGreaterThan(ocean[1])
    expect(dry[1]).toBeGreaterThan(dry[2])
  })

  it('monotone bins across the range', () => {
    const bins = 255
    let prev = -1
    for (let h = MIN; h <= MAX; h += 37) {
      const idx = terrainBinIndex(h, MIN, MAX, SEA, bins)
      expect(idx).toBeGreaterThanOrEqual(prev)
      expect(idx).toBeLessThanOrEqual(bins)
      prev = idx
    }
  })
})
