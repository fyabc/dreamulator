import { describe, expect, it } from 'vitest'
import {
  buildGalacticBandRibbon,
  galacticBandHalfWidthDeg,
  galacticBandSigmasDeg,
  galacticBandColorAt,
} from './exploreGalacticBand'

describe('explorer galactic band', () => {
  it('samples a soft band that peaks at the galactic plane', () => {
    const center = galacticBandColorAt(0, 14, 0.35)
    const near = galacticBandColorAt(0.05, 14, 0.35)
    const edge = galacticBandColorAt(1, 14, 0.35)
    expect(center[3]).toBeGreaterThan(near[3])
    expect(near[3]).toBeGreaterThan(edge[3])
    expect(edge[3]).toBeLessThan(10)
    expect(galacticBandColorAt(0, 14, 0)[3]).toBe(0)
    expect(galacticBandHalfWidthDeg(14)).toBeCloseTo(21, 9)
    expect(galacticBandSigmasDeg(14).outer).toBeGreaterThan(galacticBandSigmasDeg(14).core)
  })

  it('builds a great-circle ribbon on the requested radius', () => {
    const pole: [number, number, number] = [0.2, -0.5, 0.8]
    const widthDeg = 14
    const radius = 100
    const ribbon = buildGalacticBandRibbon(pole, widthDeg, radius, 36, 4)
    const len = Math.hypot(pole[0], pole[1], pole[2])
    const unitPole = [pole[0] / len, pole[1] / len, pole[2] / len]
    const halfRad = galacticBandHalfWidthDeg(widthDeg) * Math.PI / 180
    const columns = 5
    for (let i = 0; i <= 36; i++) {
      for (let j = 0; j <= 4; j++) {
        const vertex = i * columns + j
        const x = ribbon.positions[vertex * 3]
        const y = ribbon.positions[vertex * 3 + 1]
        const z = ribbon.positions[vertex * 3 + 2]
        expect(Math.hypot(x, y, z)).toBeCloseTo(radius, 6)
        expect(ribbon.normals[vertex * 3]).toBeCloseTo(x / radius, 5)
        expect(ribbon.normals[vertex * 3 + 1]).toBeCloseTo(y / radius, 5)
        expect(ribbon.normals[vertex * 3 + 2]).toBeCloseTo(z / radius, 5)
      }
      const centerVertex = i * columns + 2
      const centerDot =
        (ribbon.positions[centerVertex * 3] * unitPole[0]
          + ribbon.positions[centerVertex * 3 + 1] * unitPole[1]
          + ribbon.positions[centerVertex * 3 + 2] * unitPole[2]) / radius
      expect(Math.abs(centerDot)).toBeLessThan(1e-9)
      const edgeVertex = i * columns + 4
      const edgeDot =
        (ribbon.positions[edgeVertex * 3] * unitPole[0]
          + ribbon.positions[edgeVertex * 3 + 1] * unitPole[1]
          + ribbon.positions[edgeVertex * 3 + 2] * unitPole[2]) / radius
      expect(edgeDot).toBeCloseTo(Math.sin(halfRad), 6)
    }
    for (let j = 0; j <= 4; j++) {
      const first = j
      const last = 36 * columns + j
      expect(ribbon.positions[first * 3]).toBeCloseTo(ribbon.positions[last * 3], 6)
      expect(ribbon.positions[first * 3 + 1]).toBeCloseTo(ribbon.positions[last * 3 + 1], 6)
      expect(ribbon.positions[first * 3 + 2]).toBeCloseTo(ribbon.positions[last * 3 + 2], 6)
    }
    expect(ribbon.indices.length).toBe(36 * 4 * 6)
  })
})
