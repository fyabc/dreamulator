import { expect, it, vi } from 'vitest'
import geometry from '../../../../src/dreamulator/map/cube_geometry.json' with { type: 'json' }
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { CVTMesh } from './types'
import { scalarFaces } from './cubeScalars'
import { temperatureLapseCPerM } from './climateDownscale'

vi.mock('../../api/client', () => ({ api: {} }))

function fixture(n: number) {
  return {
    grid: { frames: geometry.frames, face_size: n },
    cells: Array.from({ length: 6*n*n }, (_, id) => ({
      id, elevation: 1020, temperature_C: id, precipitation_mm: 300, npp_gc_m2_yr: 250,
    })),
  } as unknown as CVTMesh
}

function pixel(field: ReturnType<typeof scalarFaces>, face: number, x: number, y: number) {
  const { data, width } = field.tex.image
  const index = 4 * ((face * width + y) * width + x)
  return Array.from((data as unknown as Float32Array).subarray(index, index+4))
}

it.each([160,192])('agrees across all 12 edges and 8 three-way corners on %i faces', n => {
  const field = scalarFaces(fixture(n), 'temperature', 0, null, null, null)
  expect(field.tex.image.data.byteLength).toBe(6*(n+2)**2*16)
  // Independently pair edge samples by their shared physical location.
  const pairs = new Map<string, number[]>()
  geometry.frames.forEach(([normal, right, down], f) => {
    for (const x of [0, n+1]) for (let i = 0; i <= n+1; i++) {
      const coords = [[x,i]]
      if (i > 0 && i <= n) coords.push([i,x])
      for (const [a,b] of coords) {
        const inner = (v: number) => Math.max(1,Math.min(n,v))
        const axis = (v: number) => Math.max(-n,Math.min(n,2*v-1-n))
        const key = normal.map((v,j) => n*v + axis(a)*right[j] + axis(b)*down[j]).join(',')
        const mean = (pixel(field,f,inner(a),inner(b))[0] + pixel(field,f,a,b)[0]
          + pixel(field,f,inner(a),b)[0] + pixel(field,f,a,inner(b))[0])/4
        const samples = pairs.get(key) ?? []
        samples.push(mean)
        pairs.set(key,samples)
      }
    }
  })
  expect(pairs.size).toBe(12*n+8)
  expect([...pairs.values()].filter(p => p.length === 3)).toHaveLength(8)
  for (const samples of pairs.values()) {
    expect(samples.length).toBeGreaterThan(1)
    expect(Math.max(...samples)-Math.min(...samples)).toBeLessThan(.01)
  }
})

it('uses the current month but annual precipitation for the lapse rate', () => {
  const mesh = fixture(2)
  const climate = { numCells: 24, months: 2, pMonthly: new Float32Array(48).fill(500),
    tMonthly: Float32Array.from({ length: 48 }, (_,i) => i) } as MonthlyClimateData
  const layer = scalarFaces(mesh, 'temperature', 20, climate, 1, null)
  const [value,height,lapse,valid] = pixel(layer,0,2,1)
  expect([value,height,valid]).toEqual([3,1000,3])
  expect(lapse).toBeCloseTo(temperatureLapseCPerM(1000),7)
  expect(pixel(scalarFaces(mesh,'temperature',20,climate,null,null),0,2,1)[0]).toBe(1)
  expect(scalarFaces(mesh,'precipitation',0,climate,1,null).range.z)
    .toBeLessThan(scalarFaces(mesh,'precipitation',0,climate,null,null).range.z)
  const seasonal = new Float32Array(24).fill(16)
  expect(pixel(scalarFaces(mesh,'temperatureRange',0,climate,null,seasonal),0,1,2)[0]).toBe(16)
})

it('gives water and missing data zero weight without discarding a measured zero', () => {
  const mesh = fixture(2)
  mesh.cells[0].water_class = 'ocean'
  mesh.cells[1].is_lake = true
  mesh.cells[2].npp_gc_m2_yr = NaN
  mesh.cells[3].npp_gc_m2_yr = 0
  const field = scalarFaces(mesh,'npp',0,null,null,null)
  expect(pixel(field,0,1,1)).toEqual([0,0,0,0])
  expect(pixel(field,0,2,1)).toEqual([0,0,0,4])
  expect(pixel(field,0,1,2)).toEqual([0,0,0,2])
  expect(pixel(field,0,2,2)).toEqual([0,0,0,3])
  const [weighted,,,valid] = pixel(field,0,0,0)
  expect(valid).toBeCloseTo(2/3)
  expect(weighted/valid).toBeCloseTo(250,4)
})
