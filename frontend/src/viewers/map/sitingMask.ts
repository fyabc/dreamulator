import { unzlibSync } from 'fflate'
import type { SitingWater } from '../../api/settlements'
import { cubeUV } from './cubeProjection'

/** Packed two-bit classes, padded to the same rows as the map texture. */
export function decodeSitingMask(source: SitingWater) {
  const { width, height, projection, frames, zlib_base64: data } = source
  const cube = projection === 'eac-v1'
  const length = Math.ceil(width * height * (cube ? 6 : 1) / 4)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      (cube ? width !== height || width > 2560 || !Array.isArray(frames) || frames.length !== 6 ||
        frames.some(frame => !Array.isArray(frame) || frame.length !== 3 ||
          frame.some(row => !Array.isArray(row) || row.length !== 3 || !row.every(Number.isFinite)))
        : projection !== 'equirectangular' || width !== height * 2 || width > 16384)) return null
  const stride = Math.max(4096, Math.ceil(Math.sqrt(length)))
  const bytes = new Uint8Array(stride * Math.ceil(length / stride))
  try {
    const compressed = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const raw = unzlibSync(compressed, { out: bytes.subarray(0, length) })
    if (raw.length !== length) return null
  } catch {
    return null
  }
  return { bytes, stride, width, height, frames, cube }
}

// Dry sites exclude all water. Geographic land area excludes only the sea.
export function sitingDryLand(source?: SitingWater) {
  return landMask(source, false)
}

export function landIncludingLakes(source?: SitingWater) {
  return landMask(source, true)
}

function landMask(source: SitingWater | undefined, includeInland: boolean) {
  const mask = source && decodeSitingMask(source)
  if (!mask) return undefined
  const { bytes, width, height, frames, cube } = mask
  return (lon: number, lat: number) => {
    const { face, u, v } = cube && frames ? cubeUV(frames, lon, lat)
      : { face: 0, u: (lon + 180) / 360, v: (90 - lat) / 180 }
    const x = Math.max(0, Math.min(width - 1, Math.floor(u * width)))
    const y = Math.max(0, Math.min(height - 1, Math.floor(v * height)))
    const id = (face * height + y) * width + x
    const kind = (bytes[id >> 2] >> (2 * (id & 3))) & 3
    return includeInland ? kind !== 1 : kind === 0
  }
}
