import { it, expect, vi } from 'vitest'
import { gzipSync } from 'fflate'
import { cubeSources, sampleCube, unpackCube } from './cubeTerrain'
import { cubeUV } from './cubeProjection'
import { layerSourcePlan } from './layerSource'

vi.mock('../../api/client', () => ({ api: {} }))

const frames = [
  [[1,0,0],[0,1,0],[0,0,-1]], [[0,1,0],[-1,0,0],[0,0,-1]],
  [[-1,0,0],[0,-1,0],[0,0,-1]], [[0,-1,0],[1,0,0],[0,0,-1]],
  [[0,0,1],[0,1,0],[1,0,0]], [[0,0,-1],[0,1,0],[-1,0,0]],
]
const spec = { projection: 'eac-v1' as const, frames, size: 2560, preview: 640,
  scale_m: .25, offset_m: -10000, revision: 'a'.repeat(64) }

it('offers only existing tiers within the device budget on terrain and land/sea', () => {
  expect(cubeSources(undefined, 8192)).toEqual([])
  expect(cubeSources(spec, 2048)).toEqual(['preview'])
  expect(cubeSources({ ...spec, size: 640 }, 2048)).toEqual(['native'])
  expect(cubeSources({ ...spec, revision: '../' }, 8192)).toEqual([])
  expect(cubeSources(spec, 512)).toEqual([])
  const baseOptions = cubeSources(spec, 4096)
  expect(baseOptions).toEqual(['auto','preview','native'])
  for (const layer of ['terrain','landsea']) {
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
