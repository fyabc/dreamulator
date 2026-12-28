import catalog from '@dreamulator/layer-export'
import { layerArchive, paintMarkers } from '../map/layerArchive'
import { regionSurface } from './regionSurface'
import { traceShore } from '../map/terrainBuffers'
import { runCarto } from './cartoRuntime'
import { regionPoint, regionRegistration, regionRequest, type RegionJob, type RegionReply } from './regionExport'

const reply = (data: RegionReply) => self.postMessage(data)

async function run(job: RegionJob) {
  const { frame, origin, size, ids, labels, palette } = job
  const { raster, land, lake, ocean, low, high, canvas, ctx, width, height } = await regionSurface(job)
  const auxiliary = ['landsea', 'coast', 'settlements']
  const carto = ids.some(id => !auxiliary.includes(id)) ? await runCarto(job, raster, land, lake) : null
  const archive = layerArchive(file => reply({ status: 'done', file }))
  const request = regionRequest(frame, origin, size, ids, job.shading)
  const layers = []
  for (const [index, layer] of request.layers.entries()) {
    const { id } = layer
    reply({ status: 'progress', index })
    let png: Uint8Array
    if (!auxiliary.includes(id)) {
      png = carto!.read(id)
    } else {
      ctx.clearRect(0, 0, width, height)
      if (id === 'settlements') {
        paintMarkers(ctx, Math.max(1536, size), job.markers, point => [regionPoint(point, frame, width, height)])
      } else {
        const image = ctx.createImageData(width, height)
        if (id === 'coast') traceShore(land, width, height, new Uint8Array(image.data.buffer), 3, false)
        for (let i = 0; i < land.length; i++) {
          if (land[i] === 2) image.data[4 * i + 3] = 0
          if (id === 'landsea' && land[i] === 1) image.data.fill(255, 4 * i, 4 * i + 4)
        }
        ctx.putImageData(image, 0, 0)
      }
      png = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
    }
    if (ids.length === 1) return reply({ status: 'done', file: new Blob([new Uint8Array(png)], { type: 'image/png' }) })
    const file = String(index + 1).padStart(2, '0') + '-' + id + '.png'
    archive.append(file, png)
    const view = new DataView(png.buffer, png.byteOffset)
    layers.push({ ...layer, label: labels[id], file, width: view.getUint32(16), height: view.getUint32(20),
      layout: id === 'survey' ? 'sheet' : 'map', ...(id === 'settlements' && { count: job.markers.length }) })
  }
  archive.finish({
    schema: catalog.schema, scope: 'region', ...origin, ...regionRegistration(frame, size), request,
    format: 'PNG RGBA8 sRGB', no_data: 'transparent', sea_level_m: palette.sea,
    elevation_range_m: [low, high], source_pixels: job.nativeSize, elevation_sampling: 'bilinear',
    sea_mask: origin.water_mode ? 'snapshot' : ocean ? 'pack' : 'sea-level', lake_mask: Boolean(lake), survey: carto?.receipt, layers,
  })
}

self.onmessage = ({ data }: MessageEvent<RegionJob>) => {
  run(data).catch(error => { console.error('Region export failed', error); reply({ status: 'error' }) })
}
