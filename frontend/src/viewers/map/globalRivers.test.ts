import { sitingRiverMode } from './sitingWater'
import type { SitingWater } from '../../api/settlements'
import { describe, expect, it, vi } from 'vitest'
import { drawRivers, nearestRiver, riverDetail, riverPaths, riverWidth, WATER_COLOR } from './globalRivers'
import type { PointProjector } from './types'
import { activeMainLayerId, initialLayerState, linkedOverlays } from '../../components/map/layerStateInit'

const data = {
  lakeLinks: undefined, lakeWidths: undefined,
  positions: new Float32Array([0, 179, 0, -179, 1, -178, 2, -177, 3, -177]),
  edges: new Uint32Array([0,1, 1,2, 2,3, 4,2]),
  regime: new Uint8Array([0,0,1,0]),
  flow: new Float32Array([12000,700,400,80]),
}

describe('global hydrology', () => {
  it('leaves the selected theme intact and shares one water overlay in links', () => {
    const state = initialLayerState('temperature', false, 'rivers,lakes')
    expect(activeMainLayerId(state)).toBe('temperature')
    expect(linkedOverlays(state)).toBe('rivers')
    state.layers.rivers = 0
    expect(linkedOverlays(state)).toBe('')
    expect(linkedOverlays(initialLayerState(null, false, 'lakes'))).toBe('rivers')
  })

  it('uses the same projected scale for both cameras and keeps widths continuous across detail changes', () => {
    expect([400, 1000, 3000].map(riverDetail)).toEqual(['overview', 'regional', 'local'])
    expect(riverWidth(0, 400)).toBeGreaterThanOrEqual(.75)
    expect(riverWidth(1, 1350)).toBeGreaterThan(1)
    expect(riverWidth(4, 400)).toBeLessThan(1.5)
    for (const scale of [750, 1800]) {
      expect(riverWidth(2, scale - .01)).toBeCloseTo(riverWidth(2, scale + .01), 4)
    }
    expect(riverWidth(4, 50000)).toBeLessThan(2.6)
  })

  it('keeps seasonal dash paths together even with downstream-first packet ordering', () => {
    const graph = {
      ...data,
      edges: new Uint32Array([3,4, 2,3, 1,2, 0,1]),
      regime: new Uint8Array([0,1,1,0]),
    }
    expect(riverPaths(graph, 'local').paths).toContainEqual([2,1])
  })

  it('follows discharge downstream, splits seasonal reaches and reveals tributaries up close', () => {
    expect(riverPaths(data, 'overview').paths).toEqual([[0,1], [2]])
    expect(riverPaths(data, 'local').paths.flat().sort()).toEqual([0,1,2,3])
    expect(riverPaths({ ...data, flow: new Float32Array(), edges: new Uint32Array() }, 'overview').paths).toEqual([])
  })

  it('covers narrow lake crossings without inventing queryable flow or painting across wide water', () => {
    const graph = {
      positions: new Float32Array([0,0, 0,1, 0,2, 0,3, 0,4]),
      edges: new Uint32Array([0,1, 3,4]), lakeLinks: new Uint32Array([1,2, 2,3]), lakeWidths: new Float32Array([2, 120]),
      flow: new Float32Array([2000, 10]), regime: new Uint8Array(2),
    }
    const plan = riverPaths(graph, 'overview')
    expect(plan.paths).toEqual([[0], [1]])
    expect(riverPaths({ ...graph, lakeLinks: undefined }, 'overview').paths).toEqual([[0]])
    class Path {
      count = 0
      moveTo() {}
      lineTo() { this.count++ }
    }
    vi.stubGlobal('Path2D', Path)
    try {
      for (const scale of [1, 10]) {
        let ink = 0, casing = 0
        const ctx = {
          setLineDash() {},
          stroke(path: Path) {
            if (ctx.strokeStyle === WATER_COLOR) ink += path.count
            else casing += path.count
          },
        } as unknown as CanvasRenderingContext2D
        const project: PointProjector = Object.assign((lon: number, lat: number, out: { x: number; y: number }) => {
          out.x = lon * scale
          out.y = lat
          return true
        }, { epoch: 1 })
        const lines = drawRivers(ctx, graph, plan, project, 360, 180, 0, 400)
        expect(lines.map(s => s.id)).toEqual([0, 1])
        expect(ink).toBe(scale === 1 ? 4 : 2)
        expect(casing).toBe(2)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('wraps short segments, excludes hidden endpoints and picks only nearby visible lines', () => {
    vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} })
    try {
      const ctx = { setLineDash() {}, stroke() {} } as unknown as CanvasRenderingContext2D
      const project: PointProjector = Object.assign((lon: number, lat: number, out: { x: number; y: number }) => {
        out.x = lon + 180
        out.y = lat + 90
        return lat < 1
      }, { epoch: 1 })
      const lines = drawRivers(ctx, data, riverPaths(data, 'local'), project, 360, 180, 360, 2500)
      expect(lines.map(s => [s.x, s.u])).toEqual([[-1, 1], [359, 361]])
      expect(nearestRiver(lines, 0, 90)?.id).toBe(0)
      expect(nearestRiver(lines, 180, 90)).toBeUndefined()
      expect(nearestRiver(lines, 360, 97)).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

it('uses only a matching river network with the placement mask and never overlays a second lake mask', () => {
  const source = { revision: 'root', stale: false } as SitingWater
  expect(sitingRiverMode(source, 'root', false, 0)).toEqual({ matches: true, showLakes: false, opacity: 1 })
  expect(sitingRiverMode(source, 'root', false, .4).opacity).toBe(.4)
  expect(sitingRiverMode(undefined, 'root', false, .4)).toEqual({ matches: false, showLakes: true, opacity: .4 })
  for (const mode of [
    sitingRiverMode(source, 'new', false, 1), sitingRiverMode(source, 'root', true, 1),
    sitingRiverMode({ ...source, stale: true }, 'root', false, 1),
    sitingRiverMode({ ...source, revision: null }, undefined, false, 1),
  ]) expect(mode).toEqual({ matches: false, showLakes: false, opacity: 0 })
})
