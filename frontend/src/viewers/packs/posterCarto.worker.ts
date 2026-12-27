import { runCarto } from './cartoRuntime'
import type { RegionJob } from './regionExport'
import type { PosterData } from './posterTerrain'

type Job = Pick<RegionJob, 'frame' | 'runtime' | 'palette' | 'rivers'> & Pick<PosterData, 'raster' | 'land' | 'lake'>

async function compose(job: Job) {
  const ids = ['terrain', 'contours', 'water', 'graticule'] as const
  const carto = await runCarto({ ...job, ids: [...ids, 'heightkey'] }, job.raster, job.land, job.lake)
  const canvas = new OffscreenCanvas(job.raster.width, job.raster.height)
  const ctx = canvas.getContext('2d')!
  async function bitmap(id: typeof ids[number] | 'heightkey') {
    return createImageBitmap(new Blob([new Uint8Array(carto.read(id))], { type: 'image/png' }))
  }
  for (const id of ids) {
    const layer = await bitmap(id)
    ctx.drawImage(layer, 0, 0)
    layer.close()
  }
  const key = await bitmap('heightkey')
  const texture = canvas.transferToImageBitmap()
  self.postMessage({ status: 'ready', texture, key }, { transfer: [texture, key] })
}

self.onmessage = ({ data }: MessageEvent<Job>) => {
  compose(data).catch(error => { console.error(error); self.postMessage({ status: 'error' }) })
}
