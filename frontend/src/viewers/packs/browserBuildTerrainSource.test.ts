import { encode } from '@msgpack/msgpack'
import { describe, expect, it } from 'vitest'
import { terrainSourceFromBuildFiles } from './browserBuildTerrainSource'
import { decodeWorldTerrainSource } from './worldTerrainSource'

async function gzip(bytes: Uint8Array) {
  const stream = new Blob([bytes.slice().buffer as ArrayBuffer]).stream().pipeThrough(new CompressionStream('gzip'))
  return new Blob([await new Response(stream).arrayBuffer()])
}

function buildFiles(compressed: boolean) {
  const meshBytes = encode({ cells: [
    { x: 1, y: 0, z: 0, lon: 0, lat: 0, elevation: 100 },
    { x: 0, y: 0, z: -1, lon: -90, lat: 0, elevation: 500 },
  ] })
  const t = new Float32Array(24).fill(10)
  const p = new Float32Array(24).fill(12)
  p[12] = 120
  p.fill(0, 13, 24)
  const climate = encode({
    num_cells: 2,
    months: 12,
    t_monthly: new Uint8Array(t.buffer),
    p_monthly: new Uint8Array(p.buffer),
    temperature_range_c: [-10, 10],
    precipitation_range_mm: [0, 120],
  })
  const files = new Map<string, Blob>([
    ['maps/planet_terra/climate/climate_monthly.msgpack', new Blob([climate])],
  ])
  if (!compressed) files.set('maps/planet_terra/mesh/cvt_mesh.msgpack.gz', new Blob([meshBytes]))
  return { files, meshBytes, climate }
}

describe('browser build terrain source', () => {
  it('builds the five TD conditioning fields from the build mesh and monthly climate', async () => {
    const { files, meshBytes } = buildFiles(false)
    files.set('maps/planet_terra/mesh/cvt_mesh.msgpack.gz', await gzip(meshBytes))
    const input = await terrainSourceFromBuildFiles(files, 'planet_terra')
    expect(input).not.toBeNull()
    const source = decodeWorldTerrainSource(input!.bytes)
    expect(source?.cells).toBe(2)
    expect(Array.from(source!.fields.elevation_m)).toEqual([100, 500])
    expect(source!.fields.temperature_mean_c[0]).toBeCloseTo(10)
    expect(source!.fields.temperature_std_c[0]).toBeCloseTo(0)
    expect(source!.fields.precipitation_total_mm[0]).toBeCloseTo(144)
    expect(source!.fields.precipitation_total_mm[1]).toBeCloseTo(120)
    expect(source!.fields.temperature_std_c[1]).toBeCloseTo(0)
    expect(source!.fields.precipitation_cv_pct[0]).toBeCloseTo(0)
    expect(source!.fields.precipitation_cv_pct[1]).toBeCloseTo(Math.sqrt(1100) / 10 * 100)
  })

  it('falls back to longitude and latitude when a cell has no Cartesian position', async () => {
    const mesh = encode({ cells: [
      { lon: 0, lat: 0, elevation: 10 },
      { lon: 90, lat: 60, elevation: 20 },
    ] })
    const t = new Float32Array(24).fill(0)
    const p = new Float32Array(24).fill(0)
    const climate = encode({ num_cells: 2, months: 12, t_monthly: new Uint8Array(t.buffer),
      p_monthly: new Uint8Array(p.buffer), temperature_range_c: [0, 0], precipitation_range_mm: [0, 0] })
    const files = new Map<string, Blob>([
      ['maps/planet_terra/mesh/cvt_mesh.msgpack.gz', new Blob([mesh])],
      ['maps/planet_terra/climate/climate_monthly.msgpack', new Blob([climate])],
    ])
    const source = decodeWorldTerrainSource((await terrainSourceFromBuildFiles(files, 'planet_terra'))!.bytes)
    expect(source?.fields.precipitation_cv_pct[0]).toBe(0)
    expect(Array.from(source!.fields.elevation_m)).toEqual([10, 20])
  })

  it('returns null when the build lacks the mesh or monthly climate', async () => {
    const { files } = buildFiles(false)
    files.delete('maps/planet_terra/mesh/cvt_mesh.msgpack.gz')
    expect(await terrainSourceFromBuildFiles(files, 'planet_terra')).toBeNull()
  })
})
