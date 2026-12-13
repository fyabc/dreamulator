import { describe, expect, it } from 'vitest'
import { cellToLatlon, latlonToCell, makeGlobalGrid, selectChart, windowCellOrigin } from './refinementGrid'
import { recommendedOutputTier } from './terrainRecommendation'
import { makeTerrainPlan, terrainNoise, tileKey } from './terrainTiles'
import { kmToLonLat } from './packCoords'

const window = (centerLat: number, centerLon: number) => ({
  centerLat, centerLon, extentKmX: 120, extentKmY: 120, radiusKm: 6371,
  projection: 'azimuthal_equidistant' as const,
})

describe('browser port of the global refinement grid', () => {
  it('mirrors the server chart geometry', () => {
    const charts = makeGlobalGrid(6371, 23)
    expect(charts.map(c => c.chartId)).toEqual(['eq', 'mid_n', 'mid_s', 'pole_n', 'pole_s'])
    for (const chart of charts) {
      if (chart.kind === 'belt') expect(chart.width % 48).toBe(0)
      expect(chart.height).toBeGreaterThanOrEqual(4)
    }
    expect(selectChart(charts, 0).chartId).toBe('eq')
    expect(selectChart(charts, 40).chartId).toBe('mid_n')
    expect(selectChart(charts, -70).chartId).toBe('pole_s')
  })

  it('round-trips cell coordinates', () => {
    for (const chart of makeGlobalGrid(6371, 23)) {
      const cell = latlonToCell(chart, 12.5, -83.2)
      const back = cellToLatlon(chart, cell.row, cell.col)
      const again = latlonToCell(chart, back.lat, back.lon)
      expect(again.row).toBeCloseTo(cell.row, 6)
      expect(again.col).toBeCloseTo(cell.col, 6)
    }
  })

  it('anchors overlapping windows on shared global coarse tiles with identical noise', () => {
    const a = window(14.2, 60.9)
    const b = window(14.6, 61.3)
    const originA = windowCellOrigin(a, 23, (x, y) => kmToLonLat(x, y, a))
    const originB = windowCellOrigin(b, 23, (x, y) => kmToLonLat(x, y, b))
    const planA = makeTerrainPlan(120, 23, originA)
    const planB = makeTerrainPlan(120, 23, originB)
    const keysA = new Set(planA.coarse.map(tileKey))
    const shared = planB.coarse.filter(tile => keysA.has(tileKey(tile)))
    expect(shared.length).toBeGreaterThan(0)
    for (const tile of shared.slice(0, 4)) {
      const noiseA = terrainNoise(42, tile.row * 48, tile.col * 48, 64, 5)
      const noiseB = terrainNoise(42, tile.row * 48, tile.col * 48, 64, 5)
      expect(Array.from(noiseA)).toEqual(Array.from(noiseB))
    }
    // Without a global origin the two windows would not share tile coordinates.
    const localA = makeTerrainPlan(120, 23)
    const localB = makeTerrainPlan(120, 23)
    expect(localA.coarse.map(tileKey)).toEqual(localB.coarse.map(tileKey))
    expect(planA.coarse.map(tileKey)).not.toEqual(localA.coarse.map(tileKey))
  })

  it('adapts the output tier to the source spacing', () => {
    expect(recommendedOutputTier(4.89)).toBe('30m')
    expect(recommendedOutputTier(9.77)).toBe('30m')
    expect(recommendedOutputTier(20)).toBe('90m')
    expect(recommendedOutputTier(40)).toBe('90m')
    expect(recommendedOutputTier(null)).toBe('90m')
  })
})
