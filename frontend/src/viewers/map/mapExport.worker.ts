import { strToU8, Zip, ZipPassThrough } from 'fflate'
import { sha256 } from '../../projects/creationSnapshot'
import { renderClimateRaster } from './climateDownscale'
import { mapManifest, markerPositions, northFirst, terrainPixels, type ExportRequest, type ExportReply } from './mapExport'
import { settlementMarkerColor, settlementMarkerPolygon, settlementMarkerRadius } from './settlementLayer'

const reply = (message: ExportReply) => self.postMessage(message)
const parts: Blob[] = []
const layers: ExportRequest['metadata'][] = []
// PNGs are already compressed. Keep only one layer's decoded pixels at a time.
const archive = new Zip((error, bytes, final) => {
  if (error) throw error
  parts.push(new Blob([new Uint8Array(bytes)]))
  if (final) reply({ status: 'done', file: new Blob(parts, { type: 'application/zip' }) })
})

function append(name: string, bytes: Uint8Array) {
  const entry = new ZipPassThrough(name)
  archive.add(entry)
  entry.push(bytes, true)
}

async function render({ job, width }: ExportRequest) {
  const height = width / 2
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')!
  if (job.kind === 'settlements') {
    ctx.strokeStyle = '#13212b'
    ctx.lineWidth = Math.max(0.6, width / 3072)
    for (const point of job.markers) {
      const radius = Math.max(1, settlementMarkerRadius(point.tier) * width / 3072)
      ctx.fillStyle = settlementMarkerColor(point)
      for (const { x, y } of markerPositions(point.lon, point.lat, width, radius + ctx.lineWidth)) {
        ctx.beginPath()
        for (const [px, py] of settlementMarkerPolygon(point.tier, x, y, radius)) ctx.lineTo(px, py)
        ctx.closePath()
        ctx.fill()
        ctx.stroke()
      }
    }
  } else if (job.kind === 'satellite') {
    const image = job.image
    const bitmap = await createImageBitmap(new ImageData(northFirst(image), image.width, image.height))
    ctx.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
  } else {
    const pixels = job.kind === 'scalar'
      ? northFirst({ data: renderClimateRaster(job.climate), width, height })
      : terrainPixels(job.kind, job.terrain, width)
    if (!pixels.some((v, i) => i % 4 === 3 && v !== 0)) return null
    ctx.putImageData(new ImageData(pixels, width, height), 0, 0)
  }
  return canvas.convertToBlob({ type: 'image/png' })
}

self.onmessage = async ({ data }: MessageEvent<ExportRequest>) => {
  try {
    const file = await render(data)
    if (!file) return reply({ status: 'empty' })
    if (data.count === 1) return reply({ status: 'done', file })
    append(data.filename, new Uint8Array(await file.arrayBuffer()))
    layers.push({ file: data.filename, ...data.metadata })
    if (data.index + 1 < data.count) return reply({ status: 'next' })
    const manifest = mapManifest(data, layers, data.elevationFile && crypto.subtle ? await sha256(data.elevationFile) : null)
    append('manifest.json', strToU8(JSON.stringify(manifest, null, 2)))
    archive.end()
  } catch (error) {
    console.error('Map layer export failed', error)
    reply({ status: 'error' })
  }
}
