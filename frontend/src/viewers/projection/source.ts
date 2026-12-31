import { northFirst, terrainPixels } from '../map/mapExport'
import type { WorldRaster } from './types'
import { readElevationPng } from '../packs/elevationRaster'
import { sampleScale } from '../../tutorial/terrainSample'
import sampleUrl from '../../tutorial/bay-height.png'
import { makeTerrainColor, DEFAULT_WATER_DEPTH_FACTOR } from '../map/utils/terrainColor'

// Check dimensions before requesting a full RGBA decode, including JPEGs
// with application metadata before the start-of-frame marker.
export function imageSize(bytes: DataView) {
  if (bytes.byteLength < 24) return null
  if (bytes.getUint32(0) === 0x89504e47 && bytes.getUint32(4) === 0x0d0a1a0a) {
    return [bytes.getUint32(16), bytes.getUint32(20)]
  }
  if (bytes.getUint32(0) === 0x52494646 && bytes.getUint32(8) === 0x57454250 && bytes.byteLength >= 30) {
    const kind = bytes.getUint32(12)
    if (kind === 0x56503858) return [(bytes.getUint32(23,true) >>> 8) + 1, (bytes.getUint32(26,true) >>> 8) + 1]
    if (kind === 0x5650384c) {
      const packed = bytes.getUint32(21, true)
      return [(packed & 16383) + 1, ((packed >>> 14) & 16383) + 1]
    }
    if (kind === 0x56503820) return [bytes.getUint16(26,true) & 16383, bytes.getUint16(28,true) & 16383]
  }
  if (bytes.getUint16(0) !== 0xffd8) return null
  for (let i = 2; i + 9 <= bytes.byteLength && bytes.getUint8(i) === 255;) {
    const tag = bytes.getUint8(i + 1)
    if (tag === 255) { i++; continue }
    if (tag >= 192 && tag <= 207 && ![196, 200, 204].includes(tag)) {
      return [bytes.getUint16(i+7), bytes.getUint16(i+5)]
    }
    const length = bytes.getUint16(i+2)
    if (length < 2 || tag === 218) break
    i += length + 2
  }
  return null
}

export async function loadSource(file: File | null, limited: boolean) {
  if (!file) return sampleMap()
  if (file.size > 64 * 1024 ** 2) throw new RangeError()
  const size = imageSize(new DataView(await file.slice(0, 1024 ** 2).arrayBuffer()))
  if (!size || !size[0] || !size[1]) throw new Error('format')
  const max = limited ? 4096 : 8192
  if (Math.max(...size) > max || size[0] * size[1] > max * max / 2) throw new RangeError()
  const bitmap = await createImageBitmap(file)
  try {
    const { width, height } = bitmap
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(bitmap, 0, 0)
    const image = ctx.getImageData(0, 0, width, height)
    canvas.width = 0
    return image
  } finally { bitmap.close() }
}

async function sampleMap() {
  const { elevMinM, elevMaxM, seaLevelM } = sampleScale
  const response = await fetch(sampleUrl)
  if (!response.ok) throw new Error('sample')
  const { width, height, values } = await readElevationPng(await response.blob(), elevMinM, elevMaxM)
  const color = makeTerrainColor(elevMinM, elevMaxM, seaLevelM, DEFAULT_WATER_DEPTH_FACTOR)
  const image = new ImageData(width, height)
  for (let i = 0; i < values.length; i++) {
    const [r,g,b] = color(values[i], values[i] < seaLevelM)
    image.data[i * 4] = r
    image.data[i * 4 + 1] = g
    image.data[i * 4 + 2] = b
    image.data[i * 4 + 3] = 255
  }
  return image
}

// Match the layer archive's pixel centres, colour scale and transparent sea.
// WebGL readback starts at the south pole. Elevation PNGs start at the north.
export async function worldImage(raster: WorldRaster, width: number) {
  if (raster.kind === 'satellite') {
    const { image } = raster
    return { data: northFirst(image), width: image.width, height: image.height }
  }
  const decoded = await readElevationPng(raster.blob, 0, 1)
  const pixels = terrainPixels(raster.kind, {
    elevation: decoded.values, width: decoded.width, height: decoded.height,
    minM: raster.minM, maxM: raster.maxM, seaLevelM: raster.seaLevelM,
  }, width)
  return { data: pixels, width, height: width / 2 }
}
