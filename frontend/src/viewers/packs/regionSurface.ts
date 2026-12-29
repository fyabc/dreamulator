import { readElevationNpy, resizeElevation, type ElevationRaster } from './elevationRaster'
import { regionDimensions, type RegionJob } from './regionExport'

export type RegionInput = Pick<RegionJob, 'frame' | 'size' | 'elevation' | 'palette' | 'masks' | 'nativeSize'>
type Context = OffscreenCanvasRenderingContext2D

async function elevation(job: RegionInput, width: number, height: number) {
  const input = job.elevation
  if (input instanceof MessagePort) {
    const raster = await new Promise<ElevationRaster>((resolve, reject) => {
      input.onmessage = ({ data }) => data ? resolve(data) : reject(new Error('No elevation'))
      input.onmessageerror = reject
    })
    input.close()
    if (raster.width !== width || raster.height !== height) throw new Error('Selection changed')
    return raster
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

export async function regionSurface(job: RegionInput) {
  const { frame, size, palette } = job
  const { width, height } = regionDimensions(frame, size)
  const raster = await elevation(job, width, height)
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
