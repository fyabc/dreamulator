import { initialize } from '../api/terrainWaterRuntime'
import geometry from '../../../src/dreamulator/map/region_window.py?raw'
import projection from '../../../src/dreamulator/map/pyramid_view.py?raw'
import { readElevationPng, resizeElevation } from '../viewers/packs/elevationRaster'
import { DEFAULT_WATER_DEPTH_FACTOR, makeTerrainColor } from '../viewers/map/utils/terrainColor'
import { backupFiles, directoryFiles, inspectProject, openCoverage, openMap,
  type ProjectInfo, type ReadOnlyFiles } from './projectReader'
import type { WindowEntry } from './windowIndex'

export type Source = FileSystemDirectoryHandle | File
export type PreviewRequest =
  | { type: 'open'; source: Source }
  | { type: 'map'; planet: string; branch: string; full?: boolean }
  | { type: 'window'; digest: string; runtime: string }
export type PreviewReply =
  | { type: 'info'; info: ProjectInfo }
  | { type: 'base'; image: Blob; width: number; height: number; cells: number; radius: number }
  | { type: 'progress'; count: number }
  | { type: 'index'; parent: string; entries: WindowEntry[]; skipped: number; reused: number; unreadable: number }
  | { type: 'window'; image: Blob; spacing: number; low: number; high: number; digest: string }
  | { type: 'error'; code: string; stage: PreviewRequest['type'] }

function reply(message: PreviewReply) { self.postMessage(message) }

async function paint(width: number, height: number, heights: Float32Array, sea: number,
  water?: Uint8Array, cellM?: number, scale?: [number, number]) {
  let low = Infinity, high = -Infinity
  for (const z of heights) { low = Math.min(low, z); high = Math.max(high, z) }
  const color = makeTerrainColor(Math.min(scale?.[0] ?? low, sea - 1), Math.max(scale?.[1] ?? high, sea + 1),
    sea, DEFAULT_WATER_DEPTH_FACTOR)
  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d')!
  const image = ctx.createImageData(width, height)
  for (let i = 0; i < heights.length; i++) {
    const z = heights[i]
    const ocean = water ? water[i] === 1 : z < sea
    const [r, g, b] = water && water[i] > 1 ? [54, 153, 207] : color(z, ocean)
    const slope = (i % width ? heights[i - 1] - z : 0) + (i >= width ? heights[i - width] - z : 0)
    const shade = ocean || water?.[i] ? 1 : 1 + 0.48 * Math.tanh(slope / (cellM ?? 850))
    image.data.set([r * shade, g * shade, b * shade, 255], 4 * i)
  }
  ctx.putImageData(image, 0, 0)
  return { image: await canvas.convertToBlob(), low, high }
}

async function prepare(runtime: string) {
  const py = await initialize(runtime)
  await py.loadPackage('numpy')
  py.FS.writeFile('dreamulator/map/region_window.py', geometry)
  py.FS.writeFile('dreamulator/map/pyramid_view.py', projection)
  py.runPython(`
from dreamulator.map.pyramid_view import project_view, spacing_m
import numpy as np

def preview(payload):
    window = json.loads(payload)
    w, h = window['view']['span_km'], window['view']['span_km_y']
    width, height = (max(1, round(512 * n / max(w, h))) for n in (w, h))
    channels = project_view(window, width, height)
    mask = np.select([channels['ocean'], channels['lakes'], channels['channels']], [1, 2, 3])
    return [width, height, channels['elevation_m'].ravel(), mask.astype(np.uint8).ravel(),
            window['sea_level_m'], w * 1000 / width, spacing_m(window)]
`)
  return py
}

let ready: ReturnType<typeof prepare> | undefined
let files: ReadOnlyFiles
let coverage: Awaited<ReturnType<typeof openCoverage>>
let scale: [number, number]
const previews = new Map<string, Extract<PreviewReply, { type: 'window' }>>()
async function handle(request: PreviewRequest) {
  if (request.type === 'open') {
    files = request.source instanceof File ? await backupFiles(request.source) : directoryFiles(request.source)
    reply({ type: 'info', info: await inspectProject(files) })
  } else if (request.type === 'map') {
    coverage = null
    previews.clear()
    const map = await openMap(files, request.planet, request.branch)
    const raster = await readElevationPng(map.png, map.min, map.max)
    const { width, height, cells, radius } = map
    const scaled = width > 2048 ? resizeElevation(raster, 2048, Math.max(1, Math.round(2048 * height / width))) : raster
    const { image, low, high } = await paint(scaled.width, scaled.height, scaled.values, map.sea)
    scale = [low, high]
    reply({ type: 'base', image, width, height, cells, radius })
    coverage = await openCoverage(files, map)
    const result = await coverage?.index(count => {
      if (count < 10 || count % 10 === 0) reply({ type: 'progress', count })
    }, request.full)
    reply({ type: 'index', parent: coverage?.parent ?? '', entries: result?.entries ?? [],
      skipped: result?.skipped ?? 0, reused: result?.reused ?? 0, unreadable: result?.unreadable ?? 0 })
  } else {
    if (!coverage) throw new Error('stale')
    const blob = await coverage.snapshot(request.digest)
    const cached = previews.get(request.digest)
    if (cached) return reply(cached)
    const py = await (ready ??= prepare(request.runtime).catch(e => { ready = undefined; throw e }))
    py.globals.set('payload', await blob.text())
    try {
      const proxy = py.runPython('preview(payload)')
      try {
        const [width, height, values, water, sea, cellM, spacing] = proxy.toJs()
        const image = await paint(width, height, values, sea, water, cellM, scale)
        const result = { type: 'window' as const, digest: request.digest, spacing, ...image }
        if (previews.size >= 4) previews.delete(previews.keys().next().value!)
        previews.set(request.digest, result)
        reply(result)
      } finally { proxy.destroy() }
    } finally { py.globals.delete('payload') }
  }
}

let queue = Promise.resolve()
self.onmessage = ({ data }: MessageEvent<PreviewRequest>) => {
  queue = queue.then(() => handle(data)).catch(error => {
    const code = error instanceof DOMException && error.name === 'NotAllowedError' ? 'permission'
      : error.message?.startsWith('terrain_water_') ? 'stale' : error.message
    reply({ type: 'error', stage: data.type, code })
  })
}
