import { inlandLake } from './rasterDomain'
import { isOceanCell } from './scalarLayers'
import type { SurfaceJob } from './surfaceComposer'
import type { CVTMesh } from './types'

function collectChannels(cells: CVTMesh['cells'], seaLevelM: number) {
  const n = cells.length
  const ids = new Uint32Array(n)
  const land = new Uint8Array(n)
  const lake = new Uint8Array(n)
  const ice = new Float32Array(n)
  const biome = new Array<string>(n)
  const tempC = new Float32Array(n)
  const rainMm = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const cell = cells[i]
    ids[i] = cell.id
    land[i] = Number(!isOceanCell(cell, seaLevelM))
    lake[i] = Number(inlandLake(cell))
    ice[i] = cell.ice_thickness_m ?? 0
    biome[i] = cell.biome ?? ''
    tempC[i] = cell.temperature_C ?? NaN
    rainMm[i] = cell.precipitation_mm ?? NaN
  }
  return { ids, land, lake, ice, biome, climate: { tempC, rainMm } }
}

export function surfaceChannelReader(cells: CVTMesh['cells'], seaLevelM: number) {
  let channels: ReturnType<typeof collectChannels> | undefined
  return () => channels ??= collectChannels(cells, seaLevelM)
}

/** Structured cloning two large rasters can stall a drag. Transfer private
 * copies only: picking, terrain and the second stage still use the originals. */
export function sendSurfaceJob(worker: Worker, job: SurfaceJob) {
  const cellIdMap = job.cellIdMap.slice()
  const exchange = job.exchange && { ...job.exchange, elevation: job.exchange.elevation.slice() }
  const transfers = [cellIdMap.buffer]
  if (exchange) transfers.push(exchange.elevation.buffer)
  worker.postMessage({ ...job, cellIdMap, exchange }, transfers)
}
