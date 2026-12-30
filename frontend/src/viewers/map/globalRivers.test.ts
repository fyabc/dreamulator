import { describe, expect, it, vi } from 'vitest'
import { drawRivers, nearestRiver, riverPaths } from './globalRivers'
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

  it('follows discharge downstream, splits seasonal reaches and reveals tributaries up close', () => {
    expect(riverPaths(data, 'overview').paths).toEqual([[0,1], [2]])
    expect(riverPaths(data, 'local').paths.flat().sort()).toEqual([0,1,2,3])
    expect(riverPaths({ ...data, flow: new Float32Array(), edges: new Uint32Array() }, 'overview').paths).toEqual([])
  })

  it('covers narrow lake crossings without inventing queryable flow or painting across wide water', () => {
    const graph = {
      positions: new Float32Array([0,0, 0,1, 0,2, 0,3, 0,4]),
      edges: new Uint32Array([0,1, 3,4]), lakeLinks: new Uint32Array([1,2, 2,3]), lakeWidths: new Float32Array([2, 2]),
      flow: new Float32Array([2000, 10]), regime: new Uint8Array(2),
    }
    const plan = riverPaths(graph, 'overview')
    expect(plan.paths).toEqual([[0], [1]])
    expect(riverPaths({ ...graph, lakeLinks: undefined }, 'overview').paths).toEqual([[0]])
    let count = 0
    vi.stubGlobal('Path2D', class { moveTo() {} lineTo() { count++ } })
    try {
      const ctx = { setLineDash() {}, stroke() {} } as unknown as CanvasRenderingContext2D
      for (const scale of [1, 10]) {
        count = 0
        const project: PointProjector = Object.assign((lon: number, lat: number, out: { x: number; y: number }) => {
          out.x = lon * scale
          out.y = lat
          return true
        }, { epoch: 1 })
        const lines = drawRivers(ctx, graph, plan, project, 360, 180, 0, 'overview')
        expect(lines.map(s => s.id)).toEqual([0, 1])
        expect(count).toBe(scale === 1 ? 4 : 2)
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
      const lines = drawRivers(ctx, data, riverPaths(data, 'local'), project, 360, 180, 360, 'local')
      expect(lines.map(s => [s.x, s.u])).toEqual([[-1, 1], [359, 361]])
      expect(nearestRiver(lines, 0, 90)?.id).toBe(0)
      expect(nearestRiver(lines, 180, 90)).toBeUndefined()
      expect(nearestRiver(lines, 360, 97)).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
