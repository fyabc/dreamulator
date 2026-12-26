import type { ExploreInitMessage, ExploreTileMessage } from '../viewers/explore/exploreTileProtocol'
import type { PaletteTables } from '../viewers/map/surfaceComposer'
import type { PackWindow } from '../viewers/packs/packCoords'

// Bump when geometry, shading, or the packed buffer layout changes.
const FORMAT = 1
type Stamp = Promise<string | null>

// Content identifiers are computed once per source, not once per tile.
// A failed digest disables reuse rather than falling back to a URL or tile id.
async function digest(...parts: (string | Blob | ArrayBufferView)[]): Stamp {
  try {
    const bytes = await new Blob(parts as BlobPart[]).arrayBuffer()
    const result = await crypto.subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(result), b => b.toString(16).padStart(2, '0')).join('')
  } catch {
    return null
  }
}

export function sourceStamp(init: ExploreInitMessage): Stamp {
  const { cells } = init
  return digest(JSON.stringify([
    init.cacheScope, init.radiusKm, init.seaLevelM, init.tier, init.cellMapWidth, init.cellMapHeight,
    cells.biome, cells.ids.length,
  ]), init.cellIdMap, cells.ids, cells.elevation, cells.lake, cells.ice, cells.temperature, cells.precipitation)
}

export function truthStamp(blob: Blob, min: number, max: number): Stamp {
  return digest(JSON.stringify([min, max]), blob)
}

export function paletteStamp(tables: PaletteTables): Stamp {
  return digest(JSON.stringify(['land-v2', tables]))
}

export function windowStamp(id: string, frame: PackWindow, width: number, height: number, data: Float32Array): Stamp {
  return digest(JSON.stringify([id, frame, width, height]), data)
}

export async function persistentKey(job: ExploreTileMessage, cells: Stamp, truth: Stamp,
  palette: Stamp, windows: Stamp[]): Promise<string | undefined> {
  if (job.noRefine) return
  const inputs = await Promise.all([cells, truth, ...(job.type === 'imagery' ? [palette] : []), ...windows])
  if (inputs.some(stamp => !stamp)) return
  return JSON.stringify([FORMAT, inputs, job.level, job.x, job.y,
    job.west, job.east, job.north, job.south, job.width, job.height, ...(job.filmCoast ? ['film-coast-v1'] : [])])
}
