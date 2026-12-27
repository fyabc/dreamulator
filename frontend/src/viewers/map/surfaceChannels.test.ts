import { expect, it } from 'vitest'
import { sendSurfaceJob, surfaceChannelReader } from './surfaceChannels'
import type { SurfaceJob } from './surfaceComposer'
import type { VoronoiCell } from './types'

const cells = [
  { id: 12, elevation: 2, water_class: 'ocean', is_lake: true, ice_thickness_m: 1.25 },
  { id: 4, elevation: 5, is_lake: true, precipitation_mm: 0, temperature_C: 0, biome: 'lake' },
] as VoronoiCell[]

it('shares one set of channels across resolutions without conflating missing data with zero', () => {
  const read = surfaceChannelReader(cells, 0)
  const data = read()
  expect(read()).toBe(data)
  expect([...data.ids]).toEqual([12, 4])
  expect([...data.land]).toEqual([0, 1])
  expect([...data.lake]).toEqual([0, 1])
  expect([...data.ice]).toEqual([1.25, 0])
  expect(data.biome).toEqual(['', 'lake'])
  expect([...data.climate.tempC]).toEqual([NaN, 0])
  expect([...data.climate.rainMm]).toEqual([NaN, 0])
  expect([...surfaceChannelReader(cells, 6)().land]).toEqual([0, 0])
})

it('keeps both shared rasters and channels usable after transferring a job to the worker', () => {
  const job = {
    ...surfaceChannelReader(cells, 0)(),
    cellIdMap: Uint32Array.of(12, 4),
    exchange: { elevation: Float32Array.of(0.25, 0.5) },
  } as SurfaceJob
  const received: SurfaceJob[] = []
  const worker = { postMessage(data: SurfaceJob, transfer: ArrayBuffer[]) {
    received.push(structuredClone(data, { transfer }))
  } } as unknown as Worker
  sendSurfaceJob(worker, job)
  sendSurfaceJob(worker, { ...job, exchange: undefined })
  expect(received[0].exchange?.elevation).toEqual(Float32Array.of(0.25, 0.5))
  expect(received[1].cellIdMap).toEqual(Uint32Array.of(12, 4))
  expect(received[1].ids).toEqual(Uint32Array.of(12, 4))
  expect(job.exchange?.elevation).toEqual(received[0].exchange?.elevation)
  expect(job.cellIdMap).toEqual(received[0].cellIdMap)
})
