/**
 * VXC1 chunk binary format — single source for the TS decoder and the Node
 * bridge; the Python writer (`voxel_numpy.encode_vxc1`) mirrors this layout and is
 * pinned by cross-decode parity tests. Little-endian payload with gzip framing.
 *
 * header 20B: magic u32 "VXC1" | version u16 | lod u8 | flags u8
 *             (bit0 hydrology, bit1 climate, bit2 vegetation) | cx i32 | cz i32
 *             | overlayCount u16 | reserved u16
 * body: surfY i16[256] | waterTop i16[256] | surfBlock u8[256] | biome4 u8[16]
 *       | border i16[68] | borderWater i16[68]
 * overlays: overlayCount × { lx u8, lz u8, y i16, blk u8 }
 */

import { recipe } from './voxelRecipe.ts'
import type { ChunkFields } from './voxelFields.ts'

const side = recipe.format.chunkSide
const CELLS = side * side
const BORDER = 68
const HEADER_BYTES = 20
const MAGIC = 0x31435856 // "VXC1" little-endian

export const FLAG_HYDROLOGY = 1
export const FLAG_CLIMATE = 2
export const FLAG_VEGETATION = 4

export interface DecodedChunk extends ChunkFields {
  cx: number
  cz: number
  lod: number
  flags: number
}

export function encodeChunk(fields: ChunkFields, cx: number, cz: number, lod: number, flags: number): Uint8Array {
  const overlayBytes = fields.overlays.length * 5
  const bodyBytes = CELLS * 2 + CELLS * 2 + CELLS + 16 + BORDER * 2 + BORDER * 2
  const buf = new Uint8Array(HEADER_BYTES + bodyBytes + overlayBytes)
  const dv = new DataView(buf.buffer)
  let p = 0
  dv.setUint32(p, MAGIC, true); p += 4
  dv.setUint16(p, recipe.format.version, true); p += 2
  dv.setUint8(p, lod); p += 1
  dv.setUint8(p, flags); p += 1
  dv.setInt32(p, cx, true); p += 4
  dv.setInt32(p, cz, true); p += 4
  dv.setUint16(p, fields.overlays.length, true); p += 2
  dv.setUint16(p, 0, true); p += 2
  for (let i = 0; i < CELLS; i++) { dv.setInt16(p, fields.surfY[i], true); p += 2 }
  for (let i = 0; i < CELLS; i++) { dv.setInt16(p, fields.waterTop[i], true); p += 2 }
  for (let i = 0; i < CELLS; i++) { dv.setUint8(p, fields.surfBlock[i]); p += 1 }
  for (let i = 0; i < 16; i++) { dv.setUint8(p, fields.biome4[i]); p += 1 }
  for (let i = 0; i < BORDER; i++) { dv.setInt16(p, fields.border[i], true); p += 2 }
  for (let i = 0; i < BORDER; i++) { dv.setInt16(p, fields.borderWater[i], true); p += 2 }
  for (const [lx, y, lz, blk] of fields.overlays) {
    dv.setUint8(p, lx); p += 1
    dv.setUint8(p, lz); p += 1
    dv.setInt16(p, y, true); p += 2
    dv.setUint8(p, blk); p += 1
  }
  return buf
}

export function decodeChunk(bytes: Uint8Array): DecodedChunk {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let p = 0
  const magic = dv.getUint32(p, true); p += 4
  if (magic !== MAGIC) throw new Error('Invalid VXC1 magic')
  const version = dv.getUint16(p, true); p += 2
  if (version !== recipe.format.version) throw new Error(`Unsupported VXC1 version ${version}`)
  const lod = dv.getUint8(p); p += 1
  const flags = dv.getUint8(p); p += 1
  const cx = dv.getInt32(p, true); p += 4
  const cz = dv.getInt32(p, true); p += 4
  const overlayCount = dv.getUint16(p, true); p += 2
  p += 2 // reserved
  const surfY = new Int16Array(CELLS)
  for (let i = 0; i < CELLS; i++) { surfY[i] = dv.getInt16(p, true); p += 2 }
  const waterTop = new Int16Array(CELLS)
  for (let i = 0; i < CELLS; i++) { waterTop[i] = dv.getInt16(p, true); p += 2 }
  const surfBlock = new Uint8Array(CELLS)
  for (let i = 0; i < CELLS; i++) { surfBlock[i] = dv.getUint8(p); p += 1 }
  const biome4 = new Uint8Array(16)
  for (let i = 0; i < 16; i++) { biome4[i] = dv.getUint8(p); p += 1 }
  const border = new Int16Array(BORDER)
  for (let i = 0; i < BORDER; i++) { border[i] = dv.getInt16(p, true); p += 2 }
  const borderWater = new Int16Array(BORDER)
  for (let i = 0; i < BORDER; i++) { borderWater[i] = dv.getInt16(p, true); p += 2 }
  const overlays: Array<[number, number, number, number]> = []
  for (let i = 0; i < overlayCount; i++) {
    const lx = dv.getUint8(p); p += 1
    const lz = dv.getUint8(p); p += 1
    const y = dv.getInt16(p, true); p += 2
    const blk = dv.getUint8(p); p += 1
    overlays.push([lx, y, lz, blk])
  }
  return { surfY, surfBlock, waterTop, biome4, border, borderWater, overlays, cx, cz, lod, flags }
}

/** Overview bundle: count u32 + offset table u32[count] + concatenated chunks. */
export function encodeOverview(chunks: Uint8Array[]): Uint8Array {
  const tableBytes = 4 + chunks.length * 4
  const total = tableBytes + chunks.reduce((s, c) => s + c.length, 0)
  const buf = new Uint8Array(total)
  const dv = new DataView(buf.buffer)
  dv.setUint32(0, chunks.length, true)
  let offset = tableBytes
  for (let i = 0; i < chunks.length; i++) {
    dv.setUint32(4 + i * 4, offset, true)
    buf.set(chunks[i], offset)
    offset += chunks[i].length
  }
  return buf
}

export function decodeOverview(bytes: Uint8Array): Uint8Array[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = dv.getUint32(0, true)
  const chunks: Uint8Array[] = []
  for (let i = 0; i < count; i++) {
    const start = dv.getUint32(4 + i * 4, true)
    const end = i + 1 < count ? dv.getUint32(4 + (i + 1) * 4, true) : bytes.length
    chunks.push(bytes.subarray(start, end))
  }
  return chunks
}