import type { SavedBrowserEbm } from '../api/climateTrials'
import type { LocalProject } from './elevationProject'
import type { TerrainReply, TerrainRequest } from './browserTerrain.worker'
import { readCreationSnapshot } from './creationSnapshot'
import { browserBuildResources } from './runBrowserWorldBuild'

type Task = TerrainRequest['task']
type Output = Exclude<TerrainReply, { error: string }>

// One solver at a time, including when the map, explorer and region request the
// same source concurrently. Retire its WASM heap after the burst of reads.
let worker: Worker | undefined
let idle: ReturnType<typeof setTimeout> | undefined
let queue = Promise.resolve()
function close() {
  worker?.terminate()
  worker = undefined
}
function run(request: TerrainRequest): Promise<Output> {
  const next = queue.then(() => new Promise<Output>((resolve, reject) => {
    clearTimeout(idle)
    worker ??= new Worker(new URL('./browserTerrain.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = ({ data }: MessageEvent<TerrainReply>) => {
      if ('error' in data) reject(new Error(data.error))
      else resolve(data)
    }
    worker.onerror = event => reject(new Error(event.message))
    worker.onmessageerror = () => reject(new Error('Cannot transfer browser terrain'))
    worker.postMessage(request)
  }))
  queue = next.then(() => { idle = setTimeout(close, 15000) }, close)
  return next
}

const latest = new Map<Task, { key: string; pending: Promise<Output> }>()
function prepare(project: LocalProject, planet: string, branch: string | null, task: Task, trial?: SavedBrowserEbm) {
  const build = project.build
  const meta = build?.maps[planet]
  if (!build || !meta?.truth?.hash) throw new Error('Missing browser terrain metadata')
  const key = JSON.stringify([project.id, branch, planet, build.savedAt, build.inputHash,
    meta.truth.hash, meta.terrain_product?.cube_sha256, trial?.metadata.id, trial?.metadata.saved_at])
  const hit = latest.get(task)
  if (hit?.key === key) return hit.pending
  const load = async () => {
    const base = 'maps/' + planet + '/'
    const files = new Map<string, Blob>()
    const include = (path: string, file = build.files.get(base + path)) => {
      if (!file) throw new Error('Missing browser terrain file ' + path)
      files.set(base + path, file)
    }
    include('terrain/truth.json')
    if (task !== 'conditioning') {
      const { branchProduct } = await import('./branchFiles')
      const path = 'terrain/truth.cube.npy'
      include(path, await branchProduct(build, base + path))
    } else {
      if (trial && (!trial.assets.mesh || !trial.assets.monthly)) throw new Error('Missing trial terrain inputs')
      include('mesh/cvt_mesh.msgpack.gz', trial?.assets.mesh)
      include('climate/climate_monthly.msgpack', trial?.assets.monthly)
      if (meta.terrain_product?.authority === 'retained') {
        if (!project.creationSnapshot) throw new Error('Missing retained heightmap')
        const inputs = await readCreationSnapshot(project.creationSnapshot)
        for (const [path, file] of inputs.files) {
          if (path === 'layers/geological/input/elevation_imports.yaml' ||
              path.startsWith('layers/geological/input/elevation_sources/')) files.set(path, file)
        }
      } else {
        const png = await browserTruth(project, planet, branch)
        if (!png) throw new Error('Missing projected terrain')
        include('terrain/truth.png', png)
      }
    }
    return run({ ...browserBuildResources(), planet, meta, files, task })
  }
  const pending = load().catch(error => {
    if (latest.get(task)?.pending === pending) latest.delete(task)
    throw error
  })
  latest.set(task, { key, pending })
  return pending
}

export async function browserCube(project: LocalProject, planet: string, branch: string | null) {
  const result = await prepare(project, planet, branch, 'cube')
  if (!('cube' in result)) throw new Error('Missing browser cube')
  return result
}

export async function browserTruth(project: LocalProject, planet: string, branch: string | null): Promise<Blob | null> {
  const build = project.build
  if (build?.maps[planet]?.truth?.encoding?.dtype !== 'uint16') return null
  const png = build.files.get('maps/' + planet + '/terrain/truth.png')
  if (png) return png
  // Projects saved before the PNG was retained still own the original faces.
  const result = await prepare(project, planet, branch, 'truth')
  if (!('truth' in result)) throw new Error('Missing browser elevation truth')
  return result.truth
}

export async function browserConditioning(project: LocalProject, planet: string, branch: string | null, trial?: SavedBrowserEbm) {
  const result = await prepare(project, planet, branch, 'conditioning', trial)
  if (!('packet' in result)) throw new Error('Missing browser conditioning')
  return result
}
