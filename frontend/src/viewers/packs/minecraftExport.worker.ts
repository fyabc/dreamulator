import { describeBuildings } from '../city/cityBuildings'
import { cityPitch, type CityJob, blockDimensions, climatePlanes, type MinecraftJob, type MinecraftReply } from './minecraftExport'
import { unpackLakeLevels } from './regionSheet'
import { regionSurface } from './regionSurface'

const modules = import.meta.glob<string>([
  '../../../../src/dreamulator/result_contract.py',
  '../../../../src/dreamulator/map/{minecraft_city,minecraft_browser,minecraft_export,mc_world_channels,channel_width,channel_thresholds,voxel_core,voxel_numpy,node_runtime}.py',
], { query: '?raw', import: 'default', eager: true })
import recipe from '../../voxel-core/voxelRecipe.json?raw'

const reply = (data: MinecraftReply) => self.postMessage(data)

function prepareCity(job: CityJob) {
  const { plan, sheet, size, east, north, origin } = job
  const { width, height } = sheet.raster
  const half = size / 2
  // Derive the landmarks before clipping so the same tower survives a change of frame.
  const poses = describeBuildings(plan, 'explorer').filter(({ corners }) =>
    !corners.every(([x]) => x < east-half) && !corners.every(([x]) => x > east+half) &&
    !corners.every(([,y]) => y < north-half) && !corners.every(([,y]) => y > north+half))
  const { anchor, streets, hydrology, parcels, port, surroundings } = plan
  const geometry = JSON.stringify({ anchor, poses, streets, hydrology, parcels, port, surroundings })
  const settings = { width, height, ...cityPitch(sheet), east, north, size, ...origin, trees: job.trees,
    name: plan.settlement.name || job.key, city: job.key, source: plan.content_sha256,
    window: plan.tile.window, sea: sheet.sea, spacing: sheet.spacing }
  return { geometry, settings }
}

async function run(job: MinecraftJob | CityJob) {
  const { runtime } = job
  const { loadPyodide } = await import(/* @vite-ignore */ runtime + 'pyodide.mjs') as typeof import('pyodide')
  const py = await loadPyodide({ indexURL: runtime })
  await py.loadPackage(['scipy', 'pillow'])
  reply({ status: 'terrain' })
  const fs = py.FS
  fs.mkdirTree('/solver/dreamulator/map')
  fs.mkdirTree('/solver/dreamulator/_node_voxel/voxel-core')
  fs.writeFile('/solver/dreamulator/_node_voxel/voxel-core/voxelRecipe.json', recipe)
  for (const [name, code] of Object.entries(modules)) {
    fs.writeFile('/solver/dreamulator/' + name.split('dreamulator/').pop(), code)
  }
  const write = (key: string, data: Float32Array | Uint8Array) =>
    fs.writeFile('/tmp/' + key, new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  if ('plan' in job) {
    const { sheet } = job
    const { geometry, settings } = prepareCity(job)
    fs.writeFile('/tmp/geometry', geometry)
    write('height', sheet.raster.values)
    const levels = sheet.lakeLevels ? unpackLakeLevels(sheet.mask, sheet.lakeLevels) : null
    write('levels', Float32Array.from(sheet.mask, (m,i) => m === 2 && levels ? levels[i] : NaN))
    py.globals.set('settings', JSON.stringify(settings))
  } else {
    const { frame, size, origin, source, trees, climate, water, exaggeration } = job
    const { width, height } = blockDimensions(frame, size)
    const { raster, ocean, lake } = await regionSurface(job, { width, height })
    if (!raster.values.every(Number.isFinite)) throw new Error('Missing terrain')
    write('height', raster.values)
    if (climate) {
      const { temperature, rain } = climatePlanes(source, frame, width, height)
      write('temperature', temperature)
      write('rain', rain)
    }
    const { masks, rivers, palette } = job
    const levels = water && source.levels && masks && 'pixels' in masks
    if (water) {
      const mask = Uint8Array.from(raster.values, (z, i) =>
        (ocean ? ocean[i] : z < palette.sea) ? 1 : lake?.[i] ? 2 : 0)
      write('mask', mask)
      if (levels && masks && 'pixels' in masks) {
        const plane = unpackLakeLevels(masks.pixels, source.levels!)
        write('levels', Float32Array.from(mask, (_, i) => {
          const x = Math.floor((i % width + .5) * masks.width / width)
          const y = Math.floor((Math.floor(i / width) + .5) * masks.height / height)
          return plane[y * masks.width + x]
        }))
      }
      const lines = new Float32Array((rivers?.segs.length ?? 0) * 6)
      rivers?.segs.forEach(([[y, x], [v, u]], i) => {
        lines.set([y, x, v, u, rivers.flows[i], rivers.regimes[i]], i * 6)
      })
      write('rivers', lines)
      if (source.widths) write('widths', Float32Array.from(source.widths))
    }
    py.globals.set('settings', JSON.stringify({ width, height, frame, origin, trees, water, climate,
      levels: Boolean(levels), sea: palette.sea, exaggeration, spacing: source.spacing,
      tier: source.tier, revision: source.revision }))
  }
  py.globals.set('progress', (n: number, total: number) => reply(n === total
    ? { status: 'packing' } : { status: 'chunks', percent: Math.floor(n * 100 / total) }))
  py.runPython(`
import sys, json
from pathlib import Path
sys.path.insert(0, '/solver')
${'plan' in job ? 'from dreamulator.map.minecraft_city import export_browser_city as export_save' : 'from dreamulator.map.minecraft_browser import export_browser_region as export_save'}
export_save(Path('/tmp'), json.loads(settings), progress)
`)
  const blob = (path: string, type: string) => new Blob([new Uint8Array(fs.readFile('/tmp/' + path))], { type })
  const meta = JSON.parse(fs.readFile('/tmp/save/dreamulator_mc.json', { encoding: 'utf8' }))
  reply({ status: 'done', file: blob('world.zip', 'application/zip'), preview: blob('save/preview.png', 'image/png'),
    scale: meta.vertical_scale_m_per_block, spawn: meta.spawn_xyz })
}

self.onmessage = ({ data }: MessageEvent<MinecraftJob | CityJob>) => {
  run(data).catch(error => {
    const message = String(error)
    const reason = message.includes('CITY_HEIGHT') ? 'height' : message.includes('CITY_EMPTY') ? 'empty' : undefined
    if (!reason) console.error('Minecraft export failed', error)
    reply({ status: 'error', reason })
  })
}
