import { it, expect, vi } from 'vitest'
import { gzipSync } from 'fflate'
import { categoryTexture } from './cubeCategories'
import type { CVTMesh } from './types'
import * as THREE from 'three'
import { cubeSources, sampleCube, unpackCube } from './cubeTerrain'
import { cubeCellId, cubeUV } from './cubeProjection'
import { fillCellIdMap } from './cellIdRaster'
import { readSimulationGrid, composeColumnarMesh } from '../../api/meshColumns'
import { settlementsByCell } from './settlementLayer'
import type { SettlementDocument } from '../../api/settlements'
import { layerSourcePlan } from './layerSource'
import { checkedMapResult, resultVersion, type MapResultMetadata } from '../../api/resultContract'
import exchange from '../../../../tests/test_map/cube_exchange.json'
import geometry from '../../../../src/dreamulator/map/cube_geometry.json'

vi.mock('../../api/client', () => ({ api: {} }))

const frames = [
  [[1,0,0],[0,1,0],[0,0,-1]], [[0,1,0],[-1,0,0],[0,0,-1]],
  [[-1,0,0],[0,-1,0],[0,0,-1]], [[0,-1,0],[1,0,0],[0,0,-1]],
  [[0,0,1],[0,1,0],[1,0,0]], [[0,0,-1],[0,1,0],[-1,0,0]],
]
const spec = { projection: 'eac-v1' as const, frames, size: 2560, preview: 640,
  scale_m: .25, offset_m: -10000, revision: 'a'.repeat(64) }

it('reads the shared Python simulation, provenance and compressed seam packet', async () => {
  const grid = { ...exchange.grid, frames: geometry.frames, radius_km: 6371 }
  for (const [lon, lat, address] of exchange.lon_lat_cell) expect(cubeCellId(grid, lon, lat)).toBe(address)
  const read = (product: unknown, simulation = exchange.grid) => checkedMapResult({
    planet_id: 'p', pipeline_version: '3.0-eac', format_version: resultVersion,
    simulation_grid: simulation, terrain_product: product,
    voronoi_num_cells: exchange.grid.num_cells,
  } as MapResultMetadata)
  for (const product of exchange.products) expect(read(product).terrain_product).toEqual(product)
  for (const product of exchange.invalid_products) expect(() => read(product)).toThrow()
  expect(() => read(undefined)).toThrow()
  expect(() => read(exchange.products[0], { ...exchange.grid, id: 'eac-v1:face-column-row:96' })).toThrow()
  const { size, step, gzip, first_padded_face } = exchange.packet
  const bytes = Uint8Array.from(atob(gzip), char => char.charCodeAt(0))
  const { codes } = await unpackCube(new Blob([bytes]), size, new AbortController().signal)
  expect(Array.from(codes.slice(0, first_padded_face.length))).toEqual(first_padded_face)
  for (let index = 0; index < 6 * size ** 2; index++) {
    const row = Math.floor(index / size), face = Math.floor(row / size)
    expect(codes[(row + face * 2 + 1) * (size + 2) + index % size + 1]).toBe(index * step)
  }
})

it('offers only existing tiers within the device budget on terrain, land/sea and satellite', () => {
  expect(cubeSources(undefined, 8192)).toEqual([])
  expect(cubeSources(spec, 2048)).toEqual(['preview'])
  expect(cubeSources({ ...spec, size: 640 }, 2048)).toEqual(['native'])
  expect(cubeSources({ ...spec, revision: '../' }, 8192)).toEqual([])
  expect(cubeSources(spec, 512)).toEqual([])
  const baseOptions = cubeSources(spec, 4096)
  expect(baseOptions).toEqual(['auto','preview','native'])
  for (const layer of ['terrain','landsea','satellite']) {
    expect(layerSourcePlan({ layer, baseSource:'auto', baseOptions, terrainBase:'mesh',
      smooth:false, smoothAvailable:false, observed:false, observedRaster:false, observedDetail:false })?.ids).toEqual(baseOptions)
  }
})

it('reconstructs unsigned 16-bit codes including row resets and rejects incomplete frames', async () => {
  const delta = new Uint16Array(6*4*4)
  delta.set([65535,2,1,65535,5])
  const blob = new Blob([gzipSync(new Uint8Array(delta.buffer)).slice()])
  const signal = new AbortController().signal
  expect((await unpackCube(blob,2,signal)).codes.slice(0,5)).toEqual(new Uint16Array([65535,1,2,1,5]))
  await expect(unpackCube(blob,3,signal)).rejects.toThrow('Incomplete')
  await expect(unpackCube(blob,1,signal)).rejects.toThrow('Oversized')
})

it('reads all six face centres, poles, seams, and both sides of the date line', () => {
  const codes = new Uint16Array(6*4*4)
  for (let f=0; f<6; f++) codes.fill(100*f, f*16, (f+1)*16)
  const points = [[0,0],[90,0],[180,0],[-90,0],[0,90],[0,-90]]
  points.forEach(([lon,lat], f) => expect(sampleCube(codes,2,frames,lon,lat)*65535).toBeCloseTo(f*100))
  expect(cubeUV(frames, -180, 0).u).toBeCloseTo(cubeUV(frames, 180, 0).u)
  for (const row of [1,2]) {
    codes[4*row+3] = 100
    codes[16+4*row] = 0
  }
  for (const lon of [45-1e-7,45,45+1e-7]) expect(sampleCube(codes,2,frames,lon,0)*65535).toBeCloseTo(50)
})

const grid = { id: 'eac-v1:face-row-column:8', face_size: 8, radius_km: 6300, frames }

it('uses the lowest face on seams and the positive half-open cell at interior boundaries', () => {
  expect(cubeCellId(grid, 0, 0)).toBe(36)
  expect(cubeCellId(grid, -1e-7, 0)).toBe(35)
  expect(cubeCellId(grid, 45, 0)).toBe(39)
  expect(cubeCellId(grid, 45 + 1e-7, 0)).toBe(96)
  expect(cubeCellId(grid, 45, Math.atan(1 / Math.sqrt(2)) * 180 / Math.PI)).toBe(7)
  expect(cubeCellId(grid, 180, 0)).toBe(cubeCellId(grid, -180, 0))
  expect(cubeCellId(grid, 70, 90)).toBe(292)
  expect(cubeCellId(grid, 0, 91)).toBe(-1)
  const raster = fillCellIdMap(grid, 9, 3)
  expect(Array.from(raster.slice(9, 18), x => Math.floor(x / 64))).toEqual([2,2,3,0,0,0,1,1,2])
  expect(raster[13]).toBe(36)
})

it('packs discrete colours in native face order and keeps missing data distinct from water', () => {
  const cells = Array.from({ length: 384 }, (_, id) => ({
    id, water_class: id === 0 ? 'ocean' : 'land',
    domesticable_tags: id === 39 ? ['large_herbivores_high'] : ['staple_crops_high'],
    biogeographic_province: id > 1 ? '1.1' : null,
  }))
  const mesh = { cells, grid } as unknown as CVTMesh
  const data = categoryTexture(mesh, ['provinces', 'domesticable'], 0)
  expect(data.tex.image).toMatchObject({ width: 8, height: 8, depth: 12 })
  expect(data.tex.minFilter).toBe(THREE.NearestFilter)
  expect(data.tex.generateMipmaps).toBe(false)
  const pixels = data.tex.image.data as Uint8Array
  expect([pixels[3], pixels[7], pixels[11]]).toEqual([0, 170, 255])
  const sample = (lon: number) => {
    const i = (384 + cubeCellId(grid, lon, 0)) * 4
    return [...pixels.slice(i, i + 4)]
  }
  expect(sample(45)).toEqual([255, 138, 101, 85])
  expect(sample(45.001)).toEqual([129, 199, 132, 85])
  expect(sample(180)).toEqual(sample(-180))
  expect(() => categoryTexture({ ...mesh, cells: mesh.cells.slice(1) }, ['soil'], 0)).toThrow('dimensions')
  data.tex.dispose()
})

it('rejects incompatible cube versions, axis order and cell counts before decoding arrays', () => {
  expect(readSimulationGrid(grid, 384)).toEqual(grid)
  for (const invalid of [undefined, { ...grid, face_size: 16 }, { ...grid, radius_km: -1 },
    { ...grid, id: 'eac-v2:face-row-column:8' }, { ...grid, frames: [...frames].reverse() }]) {
    expect(() => composeColumnarMesh({ format: 'mesh-columns-v2', grid: invalid, num_cells: 384 }))
      .toThrow('Invalid simulation grid identity')
  }
})

it('resolves settlements by coordinates when a different mesh reuses a cell number', () => {
  const records = [{ cell_id: 7, lon: 0, lat: 0 }, { cell_id: 9, lon: 1, lat: -1 }]
  const doc = { planet: { id: 'p' }, settlements: records } as SettlementDocument
  expect(settlementsByCell(doc, 'p').get(7)).toEqual([records[0]])
  const groups = settlementsByCell(doc, 'p', grid)
  expect(groups.has(7)).toBe(false)
  expect(groups.get(36)).toEqual(records)
  expect(settlementsByCell(doc, 'other', grid).size).toBe(0)
})
