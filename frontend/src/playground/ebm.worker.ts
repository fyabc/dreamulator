import { decode } from '@msgpack/msgpack'
import type { ClimateTrialForcing, ClimateTrialJob, SavedClimateTrial } from '../api/climateTrials'
import { installBrowserGridSolver, loadBrowserSolver } from './browserSolverRuntime'
import type { ClimateInput } from '../climate-core/climateInput'
import { gridRules, trialCellLimit } from '../projects/worldCreation'

export type BrowserHeightmapMapping =
  | { mode: 'range'; min_m: number; max_m: number; sea_level_m: number }
  | { mode: 'threshold'; sea_level: number; max_m: number; seafloor_m: number
      curve: 'linear' | 'gamma'; gamma: number }

export type BrowserEbmMesh =
  | string
  | { image: Blob; name: string; sha256: string; mapping: BrowserHeightmapMapping }
  | { file: Blob }

export interface BrowserEbmRequest {
  runtime: string
  solver: string
  mesh: BrowserEbmMesh
  cells: number
  forcing: Partial<ClimateTrialForcing>
  config: Record<string, unknown>
  co2MoleFraction?: number
  climateInput?: ClimateInput
}

type Progress = Pick<ClimateTrialJob, 'stage' | 'cells' | 'months_done' | 'months_total' | 'moisture_pass'>

export type BrowserEbmReply = { progress: Partial<Progress> & Pick<Progress, 'stage'> }
  | { error: string; detail: string }
  | { products: { meshPayload: unknown; monthly: ArrayBuffer; yearly: ArrayBuffer;
      meshBytes: ArrayBuffer; terrain?: ArrayBuffer; inputs: SavedClimateTrial['inputs'] } }

const send = self.postMessage.bind(self) as (message: BrowserEbmReply, transfer?: Transferable[]) => void

async function resource(url: string) {
  const response = await fetch(url, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`${response.status} ${url}`)
  return new Uint8Array(await response.arrayBuffer())
}

function aligned(value: unknown, buffers: Transferable[]): unknown {
  if (value instanceof Uint8Array) {
    const bytes = new Uint8Array(value)
    buffers.push(bytes.buffer)
    return bytes
  }
  if (Array.isArray(value)) return value.map(item => aligned(item, buffers))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, aligned(item, buffers)]))
  }
  return value
}

self.onmessage = async ({ data: request }: MessageEvent<BrowserEbmRequest>) => {
  let error = 'browser_runtime'
  try {
    const limit = typeof request.mesh !== 'string' && 'image' in request.mesh ? gridRules.max : trialCellLimit
    if (!Number.isSafeInteger(request.cells) || request.cells < 1 || request.cells > limit) {
      error = 'browser_grid_limit'
      throw new RangeError('Invalid browser climate grid size')
    }
    send({ progress: { stage: 'browserRuntime', cells: request.cells } })
    const py = await loadBrowserSolver(request.runtime, request.solver)
    py.FS.mkdir('/result')

    error = 'browser_source'
    py.globals.set('trial_request', JSON.stringify({ config: request.config, forcing: request.forcing,
      co2MoleFraction: request.co2MoleFraction, climateInput: request.climateInput }))
    py.globals.set('report_progress', (json: string) => send({ progress: JSON.parse(json) as Progress }))
    if (typeof request.mesh === 'string') {
      send({ progress: { stage: 'reading' } })
      py.FS.writeFile('/mesh.bin', await resource(request.mesh))
    } else if ('file' in request.mesh) {
      send({ progress: { stage: 'reading' } })
      py.FS.writeFile('/mesh.bin', new Uint8Array(await request.mesh.file.arrayBuffer()))
    } else {
      send({ progress: { stage: 'browserMesh' } })
      py.FS.writeFile('/elevation.png', new Uint8Array(await request.mesh.image.arrayBuffer()))
      py.globals.set('elevation_request', JSON.stringify({ name: request.mesh.name, mapping: request.mesh.mapping }))
      await py.runPythonAsync(`
import json, sys
from pathlib import Path
sys.path.insert(0, '/solver')
from dreamulator.map.cvt_mesh import generate_cvt_mesh
from dreamulator.map.elevation_input import sample_elevation_import
from dreamulator.map.export import save_cvt_mesh
from dreamulator.map.importer import import_heightmap_metres
from dreamulator.map.models import ElevationMapping
from dreamulator.map.pipeline_types import TerrainPipelineConfig
source = json.loads(elevation_request)
mapping = ElevationMapping.model_validate(source['mapping'])
imported = import_heightmap_metres(Path('/elevation.png').read_bytes(), mapping, filename=source['name'])
mesh = generate_cvt_mesh(TerrainPipelineConfig.from_dict(json.loads(trial_request)['config']))
sample_elevation_import(mesh, imported)
save_cvt_mesh(Path('/mesh.bin'), mesh, normalize_initial=True)
del mesh, imported
Path('/elevation.png').unlink()
`)
    }
    error = 'browser_run'
    await installBrowserGridSolver(py, stage => send({ progress: { stage: `fast.${stage}` } }))
    py.globals.set('trial_cells', request.cells)
    await py.runPythonAsync(`
from dreamulator.climate_trial import TrialForcing, TrialSource, compute_trial, trial_mesh_bytes
from dreamulator.climate_input import ClimateInput
from dreamulator.map.pipeline_types import TerrainPipelineConfig
request = json.loads(trial_request)

compute_trial(
    TrialSource(TerrainPipelineConfig.from_dict(request['config']), Path('/mesh.bin'),
                co2_mole_fraction=request.get('co2MoleFraction'),
                climate_input=ClimateInput.model_validate(request['climateInput']) if request.get('climateInput') else None),
    TrialForcing.model_validate(request['forcing']), Path('/result'),
    trial_mesh_bytes(trial_cells),
    diagnostic_pngs=False, on_progress=lambda progress: report_progress(progress.model_dump_json()),
    fast_grid_solver=solve_grid,
)
`)

    error = 'browser_products'
    send({ progress: { stage: 'loading' } })
    const read = (name: string) => new Uint8Array(py.FS.readFile(`/result/${name}`)).buffer
    let terrain: ArrayBuffer | undefined
    if (typeof request.mesh !== 'string' && 'image' in request.mesh) {
      py.globals.set('native_key', request.mesh.sha256)
      await py.runPythonAsync(`
from dreamulator.map.export import MESH_FILENAME
from dreamulator.map.td_world_source import terrain_packet
result = Path('/result')
(result / 'terrain.msgpack').write_bytes(terrain_packet(result, result / MESH_FILENAME, native_key))
`)
      terrain = read('terrain.msgpack')
    }
    const decodeMesh = async (compressed: ArrayBuffer) => {
      const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))
      return decode(await new Response(stream).arrayBuffer())
    }
    const buffers: Transferable[] = []
    const meshBytes = read('cvt_mesh.msgpack.gz')
    const meshPayload = aligned(await decodeMesh(meshBytes), buffers)
    const monthly = read('climate_monthly.msgpack')
    const yearly = read('climate_yearly.msgpack')
    const inputs = JSON.parse(py.FS.readFile('/result/inputs.json', { encoding: 'utf8' })) as SavedClimateTrial['inputs']
    // The static solver archive ships Python sources without installed package metadata.
    inputs.solver_version = __APP_VERSION__
    send({ products: { meshPayload, monthly, yearly, meshBytes, terrain, inputs } },
      [...buffers, monthly, yearly, meshBytes, ...(terrain ? [terrain] : [])])
  } catch (cause) {
    send({ error, detail: cause instanceof Error ? cause.message : String(cause) })
  }
}
