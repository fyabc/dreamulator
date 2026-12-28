import fontUrl from '../../assets/carto/legend.ttf?url'
import type { RegionJob, RegionLayer, RegionReply, Shading } from './regionExport'
import type { ElevationRaster } from './elevationRaster'

// Vite embeds exactly the same Python sources used by region render. No world or
// project scripts are evaluated. The interpreter lives only in this export worker.
const modules = import.meta.glob<string>([
  '../../../../src/dreamulator/media/{carto_render,carto_window,satellite_color}.py',
  '../../../../src/dreamulator/map/{palettes,cartography,td_canvas_mosaic,td_canvas}.py',
  '../../../../src/dreamulator/map/{palettes,hypsometric_palettes}.json',
], { query: '?raw', import: 'default', eager: true })

async function bytes(url: string) {
  const response = await fetch(url)
  if (!response.ok) throw new Error('Carto runtime asset: ' + response.status)
  return new Uint8Array(await response.arrayBuffer())
}

type CartoLayer = RegionLayer | 'heightkey'
type CartoJob = Pick<RegionJob, 'frame' | 'rivers' | 'runtime' | 'palette'> & Partial<Pick<RegionJob,'origin'>> & { ids: CartoLayer[]; shading?: Shading }

export async function runCarto(job: CartoJob, raster: ElevationRaster, land: Uint8Array, lake?: Uint8Array) {
  self.postMessage({ status: 'preparing' } satisfies RegionReply)
  const runtime = job.runtime
  const { loadPyodide } = await import(/* @vite-ignore */ runtime + 'pyodide.mjs') as typeof import('pyodide')
  const [py, font, simplex] = await Promise.all([
    loadPyodide({ indexURL: runtime, env: { MPLBACKEND: 'Agg' } }),
    bytes(new URL(fontUrl, self.location.href).href),
    bytes(runtime + 'opensimplex-0.4.5.1-py3-none-any.whl'),
  ])
  await py.loadPackage(['scipy', 'matplotlib'])
  py.unpackArchive(simplex, 'zip', { extractDir: '/solver' })
  for (const [name, code] of Object.entries(modules)) {
    const path = '/solver/dreamulator/' + name.split('dreamulator/').pop()
    py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
    py.FS.writeFile(path, code)
  }
  py.FS.writeFile('/legend.ttf', font)
  py.FS.writeFile('/height.bin', new Uint8Array(raster.values.buffer, raster.values.byteOffset, raster.values.byteLength))
  py.FS.writeFile('/land.bin', land)
  if (lake) py.FS.writeFile('/lake.bin', lake)
  py.globals.set('settings_json', JSON.stringify({ frame: job.frame, ids: job.ids, shading: job.shading, sea: job.palette.sea,
    mode:job.origin?.water_mode, source:job.origin?.elevation_source, rivers: job.rivers, width: raster.width, height: raster.height }))
  self.postMessage({ status: 'drawing' } satisfies RegionReply)
  const receipt = py.runPython(`
import sys, json
from pathlib import Path
import numpy as np
sys.path.insert(0, '/solver')
from dreamulator.media.carto_window import render_window, SURVEY_RANGE_M
import dreamulator.media.carto_render as carto
cfg = json.loads(settings_json)
shape = (cfg["height"], cfg["width"])
dem = np.fromfile('/height.bin', dtype='<f4').reshape(shape) - cfg["sea"]
land = np.fromfile('/land.bin', dtype='u1').reshape(shape)
lake = np.fromfile('/lake.bin', dtype=bool).reshape(shape) if Path('/lake.bin').exists() else None
receipt = render_window(dem, land == 0, lake, cfg['frame'], cfg.get('rivers'), tuple(cfg['ids']),
                        Path('/out'), font_path=Path('/legend.ttf'), **cfg.get('shading', {}))
if cfg.get('mode'):
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo
    info = PngInfo()
    info.add_text('water_mode', cfg['mode'])
    info.add_text('elevation_source', cfg['source'])
    for path in Path('/out').glob('*.png'):
        with Image.open(path) as im:
            im.load()
            im.save(path, pnginfo=info)
json.dumps(dict(receipt, scale_m=SURVEY_RANGE_M, minor_m=carto.CONTOUR_MINOR_M, major_m=carto.CONTOUR_MAJOR_M))
`) as string
  return { receipt: JSON.parse(receipt), read: (id: CartoLayer): Uint8Array =>
    py.FS.readFile('/out/' + (id === 'survey' ? 'topo' : id) + '.png') }
}
