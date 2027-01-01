import { readCreationSnapshot, sha256 } from './creationSnapshot'
import type { BuildEvent, WorldBuildReply, WorldBuildRequest } from './worldBuild.worker'
import type { BrowserWorldBuild } from './elevationProject'
import { getProject, updateProject } from './projectStore'
import { browserBuildOrigin } from './buildOrigin'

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
  signal.throwIfAborted()
  const build = await new Promise<BrowserWorldBuild>((resolve, reject) => {
    const worker = new Worker(new URL('./worldBuild.worker.ts', import.meta.url), { type: 'module' })
    function finish(error: unknown, result?: BrowserWorldBuild) {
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
      else finish(null, data.build)
    }
    const request: WorldBuildRequest = { id: world, files: snapshot.files, inputHash, runtime, solver }
    worker.postMessage(request)
  })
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
