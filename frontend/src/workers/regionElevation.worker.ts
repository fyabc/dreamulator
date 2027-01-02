import type { SitingWater } from '../api/settlements'
import type { LonLat } from '../viewers/map/utils/mapCoords'
import { regionLanding } from '../viewers/packs/regionLanding'
import {
  elevationPng, elevationTiff, readElevationNpy, readElevationPng, readProjectedElevation, resizeElevation, sampleGlobalElevation,
  type ElevationFormat, type ElevationRaster, type GlobalElevation, type TruthSource,
} from '../viewers/packs/elevationRaster'
import type { PackWindow } from '../viewers/packs/packCoords'

/**
 * Every reply echoes the request's `requestId`: one worker serves several
 * requests in a row, and a reply to a superseded request must not be mistaken
 * for the current one.
 */
export type ElevationWorkerRequest =
  | {
    kind: 'global'; blob: Blob; retained?: boolean; projected?: TruthSource; min: number; max: number; window: PackWindow; pixelCentres: boolean; context?: PackWindow | null
    /** Identifies the blob across requests, so the decoded form can be reused. */
    cacheKey?: number
    locate?: { sea: number; water?: SitingWater }
  }
  | { kind: 'context'; blob: Blob; min: number; max: number; window: PackWindow; pixelCentres: boolean }
  | { kind: 'project-png'; blob: Blob; min: number; max: number; maxSide: number }
  | { kind: 'project-raster'; raster: ElevationRaster }
  | { kind: 'pack'; blob: Blob; previewSide?: number }
  | { kind: 'export'; size: number | null; format: ElevationFormat; metadata: Record<string, unknown>; raster?: ElevationRaster }

export type ElevationWorkerRequestEnvelope = ElevationWorkerRequest & { requestId?: number }
type SampleRequest = { tile?: { x: number; y: number; span: number }; kind: 'sample'; size: number; window: PackWindow; cacheKey: number; port: MessagePort }

export type ElevationWorkerResult =
  | { kind: 'landing'; point: LonLat | null; requestId?: number }
  /** `coarse` marks a quick first picture of a selection, replaced by the full one that follows. */
  | { kind: 'preview'; raster: ElevationRaster; sourceWidth: number; sourceHeight: number; coarse: boolean; requestId?: number }
  | { kind: 'context'; raster: ElevationRaster; requestId?: number }
  | { kind: 'ready'; width: number; height: number; requestId?: number }
  | { kind: 'file'; blob: Blob; requestId?: number }
  | { kind: 'error'; requestId?: number }

/** Side of the quick first picture of a selection, in pixels. */
const COARSE_PREVIEW_SIZE = 160

let source: GlobalElevation | undefined
let window: PackWindow | undefined
let pixelCentres = false
let decodedKey: number | undefined

self.onmessage = async ({ data }: MessageEvent<ElevationWorkerRequestEnvelope | SampleRequest>) => {
  if (data.kind === 'sample') {
    // Share the decoded world raster with the colour export without a second 8K decode.
    try {
      if (!source || !window || decodedKey !== data.cacheKey) throw new Error('Source changed')
      const raster = sampleGlobalElevation(source, data.window, data.size, pixelCentres, data.tile)
      data.port.postMessage(raster, [raster.values.buffer])
    } catch {
      data.port.postMessage(null)
    } finally {
      data.port.close()
    }
    return
  }
  const requestId = data.requestId
  const reply = (message: ElevationWorkerResult, transfer?: Transferable[]) => {
    const envelope = { ...message, requestId } satisfies ElevationWorkerResult
    if (transfer) self.postMessage(envelope, { transfer })
    else self.postMessage(envelope)
  }
  try {
    if (data.kind === 'global') {
      if (data.cacheKey === undefined || data.cacheKey !== decodedKey || !source) {
        source = data.retained
          ? await (await import('../viewers/packs/worldTerrainSource')).readNativeTerrain(data.blob)
          : data.projected ? await readProjectedElevation(data.blob, data.projected)
            : await readElevationPng(data.blob, data.min, data.max)
        decodedKey = data.cacheKey
      }
      window = data.window
      pixelCentres = data.pixelCentres
      if (data.locate) {
        const { sea, water } = data.locate
        reply({ kind: 'landing', point: regionLanding(source, window, pixelCentres, sea, water) })
        return
      }
      const rowPitch = Math.PI * window.radiusKm / (pixelCentres ? source.height : Math.max(1, source.height - 1))
      const previewSize = Math.min(1024, Math.max(384, Math.ceil(window.extentKmY / rowPitch)))
      // The quick picture comes first, so that a moved selection shows the
      // right place at once while the full one is still being sampled.
      if (previewSize > COARSE_PREVIEW_SIZE) {
        const coarse = sampleGlobalElevation(source, window, COARSE_PREVIEW_SIZE, pixelCentres)
        reply({ kind: 'preview', raster: coarse, sourceWidth: source.width, sourceHeight: source.height, coarse: true },
          [coarse.values.buffer])
      }
      const raster = sampleGlobalElevation(source, window, previewSize, pixelCentres)
      reply({ kind: 'preview', raster, sourceWidth: source.width, sourceHeight: source.height, coarse: false }, [raster.values.buffer])
      if (data.context) sendContext(source, data.context, pixelCentres, reply)
    } else if (data.kind === 'context') {
      const global = await readElevationPng(data.blob, data.min, data.max)
      sendContext(global, data.window, data.pixelCentres, reply)
    } else if (data.kind === 'project-png') {
      const view = new DataView(await data.blob.slice(0, 24).arrayBuffer())
      const width = view.getUint32(16)
      if (!width || width > data.maxSide || width !== view.getUint32(20)) throw new Error('Invalid source dimensions')
      const raster = await readElevationPng(data.blob, data.min, data.max)
      reply({ kind: 'preview', raster, sourceWidth: raster.width, sourceHeight: raster.height, coarse: false }, [raster.values.buffer])
    } else if (data.kind === 'project-raster') {
      source = data.raster
      window = undefined
      reply({ kind: 'ready', width: source.width, height: source.height })
    } else if (data.kind === 'pack') {
      const packed = readElevationNpy(await data.blob.arrayBuffer())
      source = packed
      window = undefined
      if (data.previewSide) {
        const { width, height } = source
        const scale = Math.min(1, data.previewSide / Math.max(width, height))
        const raster = resizeElevation(packed, Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)))
        reply({ kind: 'preview', raster, sourceWidth: width, sourceHeight: height, coarse: false }, [raster.values.buffer])
        self.close()
      } else reply({ kind: 'ready', width: source.width, height: source.height })
    } else {
      const { size } = data
      // A native float64 source is always sampled into a window before export.
      const input = data.raster ?? source
      if (!input) throw new Error('Missing elevation export source')
      const longest = Math.max(input.width, input.height)
      let raster = data.raster
      if (!raster && window && size !== null) raster = sampleGlobalElevation(input, window, size, pixelCentres)
      if (!raster) {
        if (!(input.values instanceof Float32Array)) throw new Error('Missing native selection size')
        const packed = { ...input, values: input.values }
        raster = size === null ? packed : resizeElevation(packed, Math.max(1, Math.round(size * input.width / longest)),
          Math.max(1, Math.round(size * input.height / longest)))
      }
      const blob = data.format === 'png' ? await elevationPng(raster, data.metadata) : elevationTiff(raster, data.metadata)
      reply({ kind: 'file', blob })
    }
  } catch (error) {
    console.error('[regionElevation.worker]', error)
    reply({ kind: 'error' })
  }
}

type Reply = (message: ElevationWorkerResult, transfer?: Transferable[]) => void

function sendContext(source: GlobalElevation, frame: PackWindow, pixelCentres: boolean, reply: Reply) {
  const raster = sampleGlobalElevation(source, frame, 768, pixelCentres)
  reply({ kind: 'context', raster }, [raster.values.buffer])
}
