import { readElevationNpy, resizeElevation, type ElevationRaster } from './elevationRaster'
import { regionDimensions, type RegionJob } from './regionExport'
import type { RiverData } from './types'

export type RegionInput = Pick<RegionJob, 'frame' | 'size' | 'elevation' | 'palette' | 'masks' | 'nativeSize'>
type Context = OffscreenCanvasRenderingContext2D

export async function readRegionElevation(job: RegionInput, width: number, height: number) {
  const input = job.elevation
  if (input instanceof MessagePort) {
    const raster = await new Promise<ElevationRaster>((resolve, reject) => {
      input.onmessage = ({ data }) => data ? resolve(data) : reject(new Error('No elevation'))
      input.onmessageerror = reject
    })
    input.close()
    const expected = regionDimensions(job.frame, job.size)
    if (raster.width !== expected.width || raster.height !== expected.height) throw new Error('Selection changed')
    return resizeElevation(raster, width, height)
  }
  const data = input instanceof Blob ? readElevationNpy(await input.arrayBuffer()) : input
  job.nativeSize = [data.width, data.height]
  return resizeElevation(data, width, height)
}

async function readMask(url: string, ctx: Context) {
  const res = await fetch(url)
  if (!res.ok) throw new Error('Missing pack mask')
  const bitmap = await createImageBitmap(await res.blob())
  const { width, height } = ctx.canvas
  ctx.imageSmoothingEnabled = false
  ctx.drawImage(bitmap, 0, 0, width, height)
  bitmap.close()
  const pixels = ctx.getImageData(0, 0, width, height).data
  const mask = new Uint8Array(width * height)
  for (let i = 0; i < mask.length; i++) mask[i] = Number(pixels[4 * i] > 127)
  return mask
}

export async function regionSurface(job: RegionInput, dimensions = regionDimensions(job.frame, job.size)) {
  const { palette } = job
  const { width, height } = dimensions
  const raster = await readRegionElevation(job, width, height)
  let low = Infinity, high = -Infinity
  for (const z of raster.values) {
    if (!Number.isFinite(z)) continue
    low = Math.min(low, z)
    high = Math.max(high, z)
  }
  if (!Number.isFinite(low)) throw new Error('No coverage')
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!
  const { masks } = job
  function extract(value: number) {
    if (!masks || !('pixels' in masks)) return undefined
    const channel = new Uint8Array(width * height)
    for (let row = 0; row < height; row++) {
      const offset = Math.floor((row + .5) * masks.height / height) * masks.width
      for (let col = 0; col < width; col++) {
        channel[row * width + col] = Number(masks.pixels[offset + Math.floor((col + .5) * masks.width / width)] === value)
      }
    }
    return channel
  }
  const ocean = masks && 'sea' in masks ? await readMask(masks.sea, ctx) : extract(1)
  const lake = masks && 'lake' in masks ? await readMask(masks.lake, ctx) : extract(2)
  const land = Uint8Array.from(raster.values, (z, i) => !Number.isFinite(z) ? 2
    : ocean ? Number(!ocean[i]) : Number(z > palette.sea))
  return { raster, land, lake, ocean, low, high, canvas, ctx, width, height }
}

/** Preview widths are cartographic. Save generation uses the actual channel widths. */
export function riverPixels(ctx: Context, frame: RegionInput['frame'], rivers?: RiverData | null) {
  const { width, height } = ctx.canvas
  ctx.clearRect(0, 0, width, height)
  if (rivers) {
    ctx.lineCap = 'round'
    for (const [i, [[y0, x0], [y1, x1]]] of rivers.segs.entries()) {
      ctx.lineWidth = 1 + Math.sqrt((rivers.flows[i] ?? 0) / Math.max(1, rivers.flowMax)) * 3
      ctx.beginPath()
      ctx.moveTo(width * (.5 + x0 / frame.extentKmX), height * (.5 - y0 / frame.extentKmY))
      ctx.lineTo(width * (.5 + x1 / frame.extentKmX), height * (.5 - y1 / frame.extentKmY))
      ctx.stroke()
    }
  }
  return ctx.getImageData(0, 0, width, height).data
}
