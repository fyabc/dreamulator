import type { DataTexture } from 'three'
import type { CVTMesh } from './types'
import { displayKoppenClass, koppenClassColor, marineKoppenBands } from './koppenDownscale'
import { KOPPEN_COLORS } from './utils/colorScales'
import { loadCellIdMap } from './useCellIdMap'
import { downloadBlob } from '../../utils/downloadBlob'

export interface KoppenPicture {
  mesh?: CVTMesh | null
  sea?: number
  texture: DataTexture | null
}

const colors = Object.entries({ ...KOPPEN_COLORS, ...marineKoppenBands })
const byRgb = new Map(colors.map(([code, hex]) => [parseInt(hex.slice(1), 16), code]))

function readPixels(texture: DataTexture) {
  const { width, height, data } = texture.image
  const pixels = data as unknown as Uint8Array
  return { width, height, pixels, codeAt: (x: number, y: number) => {
    const i = (y * width + x) * 4
    return pixels[i + 3] ? byRgb.get((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]) : undefined
  } }
}

/** Area fraction on model cells or a latitude-weighted sample of the displayed image. */
export function aridShare({ mesh, sea = 0, texture }: KoppenPicture) {
  let total = 0, arid = 0
  const add = (code: string | null | undefined, weight: number) => {
    if (!code || !/^[A-E]/.test(code)) return
    total += weight
    if (code.startsWith('B')) arid += weight
  }
  if (texture) {
    const { width, height, codeAt } = readPixels(texture)
    const step = Math.max(1, Math.floor(width / 1024))
    for (let y = Math.floor(step / 2); y < height; y += step) {
      const weight = Math.sin(Math.PI * (y + 0.5) / height)
      for (let x = Math.floor(step / 2); x < width; x += step) add(codeAt(x, y), weight)
    }
  } else if (mesh) {
    for (const c of mesh.cells) add(displayKoppenClass(c, sea), c.area_km2 ?? 1)
  }
  return total ? arid / total : null
}

/** A presentation image separate from the world data archive. */
export async function saveKoppenPicture({ mesh, sea = 0, texture }: KoppenPicture, title: string, filename: string) {
  const width = texture?.image.width ?? 2048, height = texture?.image.height ?? 1024
  const image = new ImageData(width, height)
  if (texture) {
    const { pixels } = readPixels(texture)
    for (let y = 0; y < height; y++) {
      const row = (height - 1 - y) * width * 4
      image.data.set(pixels.subarray(row, row + width * 4), y * width * 4)
    }
  } else if (mesh) {
    const ids = await loadCellIdMap(mesh, width, height)
    const rgb = new Map(mesh.cells.map(cell => {
      const code = displayKoppenClass(cell, sea)
      return [cell.id, code ? parseInt((koppenClassColor(code) ?? '').slice(1), 16) : NaN]
    }))
    for (let i = 0; i < ids.length; i++) {
      const value = rgb.get(ids[i])
      if (value == null || !Number.isFinite(value)) continue
      image.data[i * 4] = value >> 16
      image.data[i * 4 + 1] = (value >> 8) & 255
      image.data[i * 4 + 2] = value & 255
      image.data[i * 4 + 3] = 255
    }
  } else return
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1536, width)
  const mapHeight = canvas.width / 2
  const columns = Math.floor(canvas.width / 170)
  canvas.height = mapHeight + 68 + Math.ceil(colors.length / columns) * 30
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#0e1c24'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.putImageData(image, 0, 0)
  if (width !== canvas.width) {
    ctx.imageSmoothingEnabled = false
    ctx.drawImage(canvas, 0, 0, width, height, 0, 0, canvas.width, mapHeight)
  }
  ctx.fillStyle = '#99e4d3'
  ctx.font = 'bold 23px sans-serif'
  ctx.fillText(title, 22, mapHeight + 34)
  ctx.font = '17px sans-serif'
  colors.forEach(([code, color], i) => {
    const x = 22 + i % columns * 170, y = mapHeight + 54 + Math.floor(i / columns) * 30
    ctx.fillStyle = color
    ctx.fillRect(x, y, 22, 18)
    ctx.fillStyle = '#ffffff'
    ctx.fillText(code, x + 30, y + 15)
  })
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve))
  if (!blob) throw new Error('PNG encoding failed')
  downloadBlob(blob, filename)
}
