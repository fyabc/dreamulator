import type { BuildPlan } from '../api/buildJobs'
import { buildSource, schedulePlan, stages, startIndex, verifyReuse, type Schedule } from './browserSchedule'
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

export async function scheduledBuild(source: Awaited<ReturnType<typeof buildSource>>, runtime: string,
  solver: string, signal: AbortSignal, onProgress: Progress, options: Schedule) {
  const { project, base, row } = source
  const world = project.id
  const archive = project.creationSnapshot
  if (!archive || project.published || world === 'earth') throw new Error('No writable browser world inputs')
  if ((await browserBuildOrigin(base)).protected_layers.length) throw new Error('protected')
  const [snapshot, hash] = await Promise.all([readCreationSnapshot(archive), sha256(archive)])
  const { parse } = await import('yaml')
  const settings = parse(await snapshot.files.get('world.yaml')!.text(), { maxAliasCount: 0 })
  if (snapshot.id !== world || settings.reference_anchor) throw new Error('Invalid build scope')
  const custom = options.force || options.start_layer || options.seed != null
  const resume = !row && !custom ? await verifiedTerrain(world, project.updatedAt, hash) : undefined
  let first = 0
  if (!resume && base && (row || (!options.force && options.seed == null))) {
    first = startIndex(await schedulePlan(source), options)
    if (first && !await verifyReuse(base, signal)) first = 0
  } else if (options.seed != null && (!Number.isSafeInteger(options.seed) || options.seed < 0)) {
    throw new Error('invalid_seed')
  }
  signal.throwIfAborted()
  for (const layer of stages.slice(0, resume ? stages.indexOf('climate') : first)) {
    onProgress({ engine: layer, layer, state: 'skipped', errors: [], bootstrap: false,
      step: null, planned_steps: null, warning: null })
  }
  if (first === stages.length && base) {
    return base.inputHash === hash ? base : { ...base, inputHash: hash }
  }
  const reuse = new Map<string, Blob>()
  if (first && base) {
    const prior = stages.slice(0, first)
    for (const [key, file] of base.files) {
      const layer = /^layers\/([a-z]+)\/derived\//.exec(key)?.[1]
      if (layer && prior.includes(layer)) reuse.set(key, file)
      if (!key.startsWith('maps/') || !prior.includes('geological')) continue
      // Climate publishes a new hydrology root. Do not carry the superseded revision into backups.
      if (!prior.includes('climate') && !/^maps\/[\w-]+\/(map\.yaml|mesh\/|geology\/|terrain\/)/.test(key)) continue
      reuse.set(key, file)
    }
  }
  // A temporary result never impersonates the authored seed when reopened or restored.
  const seed = options.seed === settings.seed?.seed ? undefined : options.seed
  const inputHash = seed == null ? hash : await sha256(new Blob([JSON.stringify([hash, seed])]))
  let saving: Promise<void> | undefined
  const build = await runBuildWorker({ id: world, files: snapshot.files, inputHash, runtime, solver,
    reuse, startLayer: first ? stages[first] : undefined, forkLayer: row?.fork_layer, inheritedSeeds: source.inheritedSeeds, seed,
    resume, checkpoint: !row && !resume && options.seed == null && first < stages.indexOf('climate') }, signal, onProgress, files => {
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
  return build
}

export async function runBrowserWorldBuild(world: string, runtime: string, solver: string, signal: AbortSignal,
  onProgress: Progress, options: Schedule = {}) {
  const project = await getProject(world)
  if (!project) throw new Error('Missing project')
  const build = await scheduledBuild(await buildSource(project), runtime, solver, signal, onProgress, options)
  if (build === project.build) return build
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
type Result = BuildPlan | BrowserWorldBuild | TerrainReuse | Map<string, Blob>
type SaveTerrain = (files: Map<string, Blob>) => void

export function runBuildWorker(request: WorldBuildRequest & { planOnly: true }, signal: AbortSignal, onProgress: Progress): Promise<BuildPlan>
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
      if ('plan' in data) finish(null, data.plan)
      else if ('event' in data) onProgress(data.event)
      else if ('checkpoint' in data) save?.(data.checkpoint)
      else if ('saving' in data) onProgress('saving')
      else if ('error' in data) finish(new Error(data.error))
      else if ('projected' in data) finish(null, data.projected)
      else finish(null, 'check' in data ? data.check : data.build)
    }
    try { worker.postMessage(request) } catch (error) { finish(error) }
  })
}
