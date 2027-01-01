import type { TerrainReuse } from './worldUpgrade'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import type { BuildEvent, WorldBuildReply, WorldBuildRequest } from './worldBuild.worker'
import type { BrowserWorldBuild } from './elevationProject'
import { getProject, updateProject } from './projectStore'
import { browserBuildOrigin } from './buildOrigin'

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
  const build = await runBuildWorker({ id: world, files: snapshot.files, inputHash, runtime, solver }, signal, onProgress)
  signal.throwIfAborted()
  // Save the last complete result in a single transaction. Compare the project revision
  // to prevent a second tab from publishing results for an edited or replaced world.
  await updateProject(world, current => {
    if (current.updatedAt !== project.updatedAt || current.published) {
      throw new DOMException('World changed during the build', 'WorldChangedError')
    }
    return { ...current, build }
  })
  return build
}

type Progress = (event: BuildEvent | 'saving') => void

export function runBuildWorker(request: WorldBuildRequest & { checkOnly: true }, signal: AbortSignal, onProgress: Progress): Promise<TerrainReuse>
export function runBuildWorker(request: WorldBuildRequest & { checkOnly?: false }, signal: AbortSignal, onProgress: Progress): Promise<BrowserWorldBuild>
export function runBuildWorker(request: WorldBuildRequest, signal: AbortSignal, onProgress: Progress) {
  signal.throwIfAborted()
  return new Promise<BrowserWorldBuild | TerrainReuse>((resolve, reject) => {
    const worker = new Worker(new URL('./worldBuild.worker.ts', import.meta.url), { type: 'module' })
    function finish(error: unknown, result?: BrowserWorldBuild | TerrainReuse) {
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
      else if ('saving' in data) onProgress('saving')
      else if ('error' in data) finish(new Error(data.error))
      else finish(null, 'check' in data ? data.check : data.build)
    }
    try { worker.postMessage(request) } catch (error) { finish(error) }
  })
}
