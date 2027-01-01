import type { TerrainReuse } from './worldUpgrade'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import type { BuildEvent, WorldBuildReply, WorldBuildRequest } from './worldBuild.worker'
import type { BrowserWorldBuild } from './elevationProject'
import { getProject, updateProject } from './projectStore'
import { browserBuildOrigin } from './buildOrigin'
import { checkBuild } from './worldDataIntegrity'
import { discardTerrain, terrainRecord } from './buildCheckpointStore'
import revisions from '../../../src/dreamulator/build_revisions.json'

const terrainProducer = JSON.stringify([__APP_VERSION__, revisions.terrain_reuse])

export async function verifiedTerrain(world: string, revision: number, inputs: string) {
  try {
    const saved = await terrainRecord(world)
    if (!saved || saved.revision !== revision || saved.inputs !== inputs ||
        saved.producer !== terrainProducer || !saved.files.size || saved.files.size !== saved.digests.size) return
    for (const [path, file] of saved.files) {
      if (!/^(maps\/|layers\/(astronomy|geological)\/derived\/)/.test(path) ||
          await sha256(file) !== saved.digests.get(path)) return
    }
    return saved.files
  } catch { return }
}

async function keepTerrain(world: string, revision: number, inputs: string, files: Map<string, Blob>) {
  const digests = new Map<string, string>()
  for (const [path, file] of files) digests.set(path, await sha256(file))
  await terrainRecord(world, prior => prior && prior.revision > revision ? prior :
    { revision, inputs, producer: terrainProducer, files, digests })
}

export function browserBuildResources() {
  const base = import.meta.env.BASE_URL
  return {
    runtime: new URL(base + __PLAYGROUND_RUNTIME_PATH__, document.baseURI).href,
    solver: new URL(base + 'data/climate_solver.zip', document.baseURI).href,
  }
}

export async function runBrowserWorldBuild(world: string, runtime: string, solver: string, signal: AbortSignal,
  onProgress: (event: BuildEvent | 'saving') => void) {
  const project = await getProject(world)
  const archive = project?.creationSnapshot
  if (!archive || project.published) throw new Error('No browser world inputs')
  if ((await browserBuildOrigin(project.build)).protected_layers.length) {
    throw new Error('Saved results protected. Create a new world from the inputs to rebuild.')
  }
  const [snapshot, inputHash] = await Promise.all([readCreationSnapshot(archive), sha256(archive)])
  if (snapshot.id !== world) throw new Error('World snapshot identity mismatch')
  const resume = await verifiedTerrain(world, project.updatedAt, inputHash)
  let saving: Promise<void> | undefined
  const build = await runBuildWorker({ id: world, files: snapshot.files, inputHash, runtime, solver,
    resume, checkpoint: !resume }, signal, onProgress, files => {
    saving = keepTerrain(world, project.updatedAt, inputHash, files).catch(() => {
      console.warn('Not enough storage to retain the terrain checkpoint')
    })
  }).catch(async error => {
    await saving
    if (resume && !signal.aborted) await discardTerrain(world, project.updatedAt)
    throw error
  })
  await saving
  await checkBuild(world, build)
  signal.throwIfAborted()
  // Save the last complete result in a single transaction. Compare the project revision
  // to prevent a second tab from publishing results for an edited or replaced world.
  await updateProject(world, current => {
    if (current.updatedAt !== project.updatedAt || current.published) {
      throw new DOMException('World changed during the build', 'WorldChangedError')
    }
    return { ...current, build }
  })
  await discardTerrain(world, project.updatedAt)
  return build
}

type Progress = (event: BuildEvent | 'saving') => void
type Result = BrowserWorldBuild | TerrainReuse | Map<string, Blob>
type SaveTerrain = (files: Map<string, Blob>) => void

export function runBuildWorker(request: WorldBuildRequest & { prepareEps: NonNullable<WorldBuildRequest['prepareEps']> }, signal: AbortSignal, onProgress: Progress): Promise<Map<string, Blob>>
export function runBuildWorker(request: WorldBuildRequest & { checkOnly: true }, signal: AbortSignal, onProgress: Progress): Promise<TerrainReuse>
export function runBuildWorker(request: WorldBuildRequest & { checkOnly?: false }, signal: AbortSignal, onProgress: Progress, save?: SaveTerrain): Promise<BrowserWorldBuild>
export function runBuildWorker(request: WorldBuildRequest, signal: AbortSignal, onProgress: Progress, save?: SaveTerrain) {
  signal.throwIfAborted()
  return new Promise<Result>((resolve, reject) => {
    const worker = new Worker(new URL('./worldBuild.worker.ts', import.meta.url), { type: 'module' })
    function finish(error: unknown, result?: Result) {
      signal.removeEventListener('abort', cancel)
      worker.terminate()
      if (result) resolve(result)
      else reject(error)
    }
    function cancel() {
      finish(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
    worker.onerror = event => finish(new Error(event.message))
    worker.onmessageerror = () => finish(new Error('Could not read browser build output'))
    worker.onmessage = ({ data }: MessageEvent<WorldBuildReply>) => {
      if ('event' in data) onProgress(data.event)
      else if ('checkpoint' in data) save?.(data.checkpoint)
      else if ('saving' in data) onProgress('saving')
      else if ('error' in data) finish(new Error(data.error))
      else if ('projected' in data) finish(null, data.projected)
      else finish(null, 'check' in data ? data.check : data.build)
    }
    try { worker.postMessage(request) } catch (error) { finish(error) }
  })
}
