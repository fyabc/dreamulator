import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { EpsRasterReply, EpsRasterRequest } from './epsMapRaster.worker'

// Keep one land pixel and one ocean pixel in each output, with no elevation change.
vi.mock('./epsElevation', async importOriginal => ({
  ...await importOriginal<typeof import('./epsElevation')>(),
  epsSmoothWidth: 2, epsSmoothHeight: 1,
  prepareEpsFineTerrain: () => ({
    rows: Float32Array.of(0), columns: Float32Array.of(0.5, 1),
    land: Uint8Array.of(1, 0), deltaM: new Float32Array(2),
  }),
}))

let reply: EpsRasterReply
const worker = {
  onmessage: (_event: { data: EpsRasterRequest }) => {},
  postMessage: (data: EpsRasterReply) => { reply = data },
}

beforeAll(async () => {
  vi.stubGlobal('self', worker)
  await import('./epsMapRaster.worker')
  worker.onmessage({ data: {
    type: 'prepare',
    grid: { latitudeCentersDeg: Float64Array.of(0), longitudeCount: 2, firstLongitudeDeg: 0 },
    model: { land: Uint8Array.of(1, 0), elevationM: new Float32Array(2) },
    raster: { elevation: Float32Array.of(1, 0), width: 2, height: 1, minM: -1, maxM: 1, seaLevelM: 0 },
  } })
  expect(reply.type).toBe('terrain')
})
afterAll(() => vi.unstubAllGlobals())

function run(days: number[], mmPerDay: number, basis?: 'reference' | 'local') {
  const months = days.map(durationDays => ({
    durationDays,
    precipitationMm: new Float32Array(2).fill(mmPerDay * durationDays),
    airTemperature2mK: new Float32Array(2).fill(298),
    lowestLayerTemperatureK: new Float32Array(2).fill(298),
    surfaceTemperatureK: new Float32Array(2).fill(298),
    seaIceFraction: Float32Array.of(0, 1),
  }))
  const original = months.map(m => m.precipitationMm.slice())
  worker.onmessage({ data: { type: 'classify', basis, climate: { year: 5, months } } })
  expect(months.map(m => m.precipitationMm)).toEqual(original)
  return reply
}

it.each([
  [8, 3, 'Af'], [365.25 / 12, 3, 'Af'], [90, 1, 'BSh'],
] as const)('classifies %d-day months by rate in both maps', (days, rain, expected) => {
  const result = run(Array.from({ length: 12 }, (_, i) => i === 0 ? days / 2 : days), rain)
  expect(result.type).toBe('koppen')
  if (result.type !== 'koppen') return
  for (const map of [result.native, result.smooth]) {
    expect(Array.from(map, index => result.codes[index])).toEqual([expected, 'SeaPermIce'])
  }
})

it('uses the actual totals for a short local year without rescaling the original rain', () => {
  for (const basis of ['reference', 'local'] as const) {
    const result = run(Array(12).fill(8), 3, basis)
    expect(result.type).toBe('koppen')
    if (result.type !== 'koppen') return
    expect(result.basis).toBe(basis)
    for (const map of [result.native, result.smooth]) {
      expect(result.codes[map[0]]).toBe(basis === 'local' ? 'BWh' : 'Af')
    }
  }
})

it('rejects partial years and invalid durations', () => {
  for (const days of [Array(11).fill(30), ...[0, -1, NaN, Infinity].map(value => [value, ...Array(11).fill(30)])]) {
    expect(run(days, 2)).toEqual({ type: 'error', phase: 'classify' })
  }
})
