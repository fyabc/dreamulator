import { paintNetwork } from './civilizationLines'
import { layerArchive, paintMarkers } from './layerArchive'
import { sha256 } from '../../projects/creationSnapshot'
import { renderClimateRaster } from './climateDownscale'
import { mapManifest, markerPositions, northFirst, terrainPixels, type ExportRequest, type ExportReply } from './mapExport'

const reply = (message: ExportReply) => self.postMessage(message)
const archive = layerArchive(file => reply({ status: 'done', file }))
const layers: ExportRequest['metadata'][] = []

async function render({ job, width }: ExportRequest) {
  const height = width / 2
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')!
  if (job.kind === 'network') {
    paintNetwork(ctx, job.layer, (lon, lat, out) => {
      out.x = (lon + 180) * width / 360
      out.y = (90 - lat) * height / 180
      return true
    }, width, height, width, 'local', Math.max(0.65, width / 4096))
  } else if (job.kind === 'settlements') {
    paintMarkers(ctx, width, job.markers, (point, radius) => markerPositions(point.lon, point.lat, width, radius))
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
    archive.append(data.filename, new Uint8Array(await file.arrayBuffer()))
    layers.push({ file: data.filename, ...data.metadata })
    if (data.index + 1 < data.count) return reply({ status: 'next' })
    const manifest = mapManifest(data, layers, data.elevationFile && crypto.subtle ? await sha256(data.elevationFile) : null)
    archive.finish(manifest)
  } catch (error) {
    console.error('Map layer export failed', error)
    reply({ status: 'error' })
  }
}
