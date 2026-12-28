import type { PyodideInterface } from 'pyodide'
import { loadBrowserSolver } from './browserSolverRuntime'

export interface PlateSummary {
  automatic: number
  minimum: number
  maximum: number
  regions: number
  variant: 'full' | 'backfill'
  plates: { id: string; color: string; area_km2: number; area_share: number; centroid_lon: number; centroid_lat: number }[]
  timings: Record<string, number>
}
export type PlateRequest =
  | { op: 'start'; base: string; elevation: Blob; mapping: string; mode: string; columns: Record<string, ArrayBuffer> }
  | { op: 'preview' | 'adjust'; regions: number }
  | { op: 'export' }

let py: PyodideInterface
const send = (value: object, transfer: Transferable[] = []) => self.postMessage(value, { transfer })
const stages: Record<string, string> = {
  'importing heightmap': 'grid', 'loading mesh': 'grid', 'extracting features': 'features',
  'segmenting plates': 'segment',
}

async function start(input: Extract<PlateRequest, { op: 'start' }>) {
  const base = input.base
  py = await loadBrowserSolver(base + __PLAYGROUND_RUNTIME_PATH__, base + 'data/climate_solver.zip')
  py.FS.mkdir('/trial')
  for (const [name, bytes] of Object.entries(input.columns)) py.FS.writeFile('/trial/' + name, new Uint8Array(bytes))
  py.FS.writeFile('/trial/elevation.png', new Uint8Array(await input.elevation.arrayBuffer()))
  py.globals.set('mapping', input.mapping)
  py.globals.set('mode', input.mode)
  py.globals.set('progress', (s: string) => send({ stage: stages[s] ?? 'model' }))
  const file: string = py.runPython(`
import sys
from pathlib import Path
sys.path.insert(0, '/solver')
from dreamulator.map.plate_inference.browser import PlateTrial
trial = PlateTrial(Path('/trial'), mapping, mode)
trial.model_file()
`)
  const response = await fetch(base + 'data/' + file, { cache: 'no-cache' })
  if (!response.ok) throw new Error('Missing plate weights')
  py.FS.writeFile('/solver/dreamulator/map/plate_inference/model_data/' + file, new Uint8Array(await response.arrayBuffer()))
  return py.runPython('trial.run(progress)') as string
}

function read(name: string) {
  return new Uint8Array(py.FS.readFile('/trial/' + name)).buffer
}

self.onmessage = async ({ data }: MessageEvent<PlateRequest>) => {
  try {
    if (data.op === 'export') {
      py.runPython('trial.export()')
      const zip = read('plates.zip')
      send({ zip }, [zip])
      return
    }
    if (data.op === 'preview' || data.op === 'adjust') py.globals.set('regions', data.regions)
    if (data.op === 'preview') {
      py.runPython('trial.preview(regions)')
      const preview = read('preview')
      send({ preview, regions: data.regions }, [preview])
      return
    }
    const summary: PlateSummary = JSON.parse(data.op === 'start' ? await start(data) : py.runPython('trial.adjust(regions)'))
    const buffers: Record<string, ArrayBuffer> = { labels: read('labels'), boundary: read('boundary') }
    if (data.op === 'start') Object.assign(buffers, { grid: read('grid'), field: read('field') })
    send({ summary, ...buffers }, Object.values(buffers))
  } catch (error) {
    console.error(error)
    send({ error: String(error).includes('insufficient land relief') ? 'relief' : 'failed' })
  }
}
