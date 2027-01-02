import type { buildProof } from './buildProof'
import type { BuildPlan } from '../api/buildJobs'
import type { BrowserWorldBuild, LocalProject } from './elevationProject'
import { branchChain, branchView, layers } from './branchFiles'
import { browserBuildOrigin, terrainPinned } from './buildOrigin'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import revisions from '../../../src/dreamulator/build_revisions.json'

export const stages = layers.filter(layer => Object.prototype.hasOwnProperty.call(revisions.algorithms, layer))
export type Schedule = { force?: boolean; start_layer?: string; seed?: number }
const profile = 'build_profile.json'
const receipt = (layer: string) => 'layers/' + layer + '/derived/build-origin.json'

export function parseBuildSeed(value: string) {
  if (!value.trim()) return undefined
  return /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value)) ? Number(value) : null
}

export function startIndex(plan: BuildPlan, options: Schedule) {
  if (options.seed != null && (!Number.isSafeInteger(options.seed) || options.seed < 0)) throw new Error('invalid_seed')
  const needed = plan.start_layer ? stages.indexOf(plan.start_layer) : stages.length
  const fork = plan.fork_layer ? Math.max(0, stages.indexOf(plan.fork_layer)) : 0
  const requested = options.start_layer ? stages.indexOf(options.start_layer) : stages.length
  if (requested < 0 || needed < 0) throw new Error('invalid_layer')
  return Math.min(needed, options.force || options.seed != null ? fork : Math.max(fork, requested))
}

async function proof(build: BrowserWorldBuild) {
  const file = build.files.get(profile)
  if (!file) return
  const data = JSON.parse(await file.text())
  const cache = data.browser_cache
  const partial = data.pending_from === 'ecology' && terrainPinned(build) &&
    data.engines?.length === 1 && data.engines[0]?.layer === 'climate' && data.engines[0].success === true
  const count = partial ? stages.indexOf('ecology') : stages.length
  if (!cache?.outputs || Object.keys(cache.outputs).length !== build.files.size - 1 ||
    !stages.every((key, i) => build.files.has(receipt(key)) === (i < count))) return
  return { partial, count, cache: cache as Awaited<ReturnType<typeof buildProof>>, saved: data }
}

function sameSeeds(saved: Record<string, number> | undefined, seeds: Record<string, number>) {
  return stages.every(layer => saved?.[layer] === seeds[layer])
}

export async function verifyReuse(build: BrowserWorldBuild, signal: AbortSignal) {
  const cache = (await proof(build))?.cache
  if (!cache) return false
  for (const [path, file] of build.files) {
    signal.throwIfAborted()
    if (path !== profile && cache.outputs[path] !== await sha256(file)) return false
  }
  return true
}

export async function buildSource(root: LocalProject, branch?: string | null, expand = true) {
  const project = await branchView(root, branch, expand)
  const chain = branchChain(root.branches ?? [], branch)
  const row = chain[chain.length - 1]
  // A child can inherit several different temporary seeds along the parent chain.
  const inheritedSeeds: Record<string, number> = {}
  if (row) {
    const owners = [...chain.slice(0, -1)].reverse()
    for (const layer of stages.slice(0, Math.max(0, stages.indexOf(row.fork_layer)))) {
      const owner = owners.find(b => layers.indexOf(b.fork_layer) <= layers.indexOf(layer))
      const file = (owner ? owner.build : root.build)?.files.get(profile)
      if (!file) continue
      const seed = JSON.parse(await file.text()).temporary_seed
      if (seed != null) {
        if (!Number.isSafeInteger(seed) || seed < 0) throw new Error('invalid_seed')
        inheritedSeeds[layer] = seed
      }
    }
  }
  // A new fork or a change of upstream seed can reuse the current parent's prefix.
  let base = project.build
  let usingParent = !!row && !row.build
  if (row) {
    const own = row.build?.files.get(profile)
    const saved = own && JSON.parse(await own.text())
    if (!base || (!sameSeeds(saved?.inherited_seeds, inheritedSeeds) &&
        !(await browserBuildOrigin(base)).protected_layers.length)) {
      const parent = await branchView(root, row.parent, expand)
      if (parent.build) {
        base = parent.build
        usingParent = true
      }
    }
  }
  return { project, chain, row, base, inheritedSeeds, usingParent }
}

type Source = Awaited<ReturnType<typeof buildSource>>
const pending = new Map<string, Promise<BuildPlan>>()

async function projected(id: string, files: Map<string, Blob>, inputHash: string, base: BrowserWorldBuild, inheritedSeeds: Record<string, number>) {
  const origins = new Map(stages.map(layer => [receipt(layer), base.files.get(receipt(layer))!]))
  const key = JSON.stringify([id, inputHash, inheritedSeeds, ...await Promise.all([...origins.values()].map(sha256))])
  const running = pending.get(key)
  if (running) return running
  const { browserBuildResources, runBuildWorker } = await import('./runBrowserWorldBuild')
  if (pending.has(key)) return pending.get(key)!
  const task = runBuildWorker({ ...browserBuildResources(), id, inputHash, files, origins, inheritedSeeds, planOnly: true },
    new AbortController().signal, () => {})
  pending.set(key, task)
  void task.then(() => { if (pending.size > 8) pending.delete(pending.keys().next().value!) }, () => pending.delete(key))
  return task
}

export async function schedulePlan({ project, chain, row, base, inheritedSeeds, usingParent }: Source): Promise<BuildPlan> {
  const archive = project.creationSnapshot!
  const origin = await browserBuildOrigin(base)
  const inherited = !!row && usingParent && (!!row.build || row.inputs.size > 0)
  let first = 0
  let verified = false
  let pendingAdoption = false
  let temporary: number | undefined
  if (base) {
    const evidence = await proof(base)
    const { cache, saved } = evidence ?? {}
    const hash = await sha256(archive)
    if (evidence && sameSeeds(saved.inherited_seeds, inheritedSeeds) && base.inputHash === hash && saved.temporary_seed == null) {
      first = evidence.count
      pendingAdoption = evidence.partial && !usingParent && !origin.protected_layers.includes('climate')
      verified = true
    } else if (cache && !evidence?.partial && !origin.protected_layers.length) {
      const snapshot = await readCreationSnapshot(archive)
      if (saved.temporary_seed != null && !usingParent) temporary = saved.temporary_seed
      // A temporary branch seed leaves the verified layers before its fork intact.
      if ((temporary == null || row) && cache.world === await sha256(snapshot.files.get('world.yaml')!)) {
        const plan = await projected(project.id, snapshot.files, hash, base, inheritedSeeds)
        first = plan.layers.findIndex(s => s.derived_fresh !== 'fresh' || s.freshness_basis !== 'projection')
        if (first < 0) first = stages.length
        verified = true
      }
    }
  }
  if (row && (inherited || temporary != null) && first > 0) first = Math.min(first, Math.max(0, stages.indexOf(row.fork_layer)))
  const layers = stages.map((name, index) => ({
    name, derived_fresh: !base ? 'absent' : index < first ? 'fresh' : verified || temporary != null ? 'stale' : 'unverified',
    input_source: [...chain].reverse().find(b => [...b.inputs.keys()].some(path => path.startsWith('layers/' + name + '/input/')))?.name ?? 'root',
    last_build_time: base?.savedAt ?? null, freshness_basis: verified ? 'projection' : null,
  }))
  return { branch: row?.name ?? null, fork_layer: row?.fork_layer ?? null, read_only: !!project.published || project.id === 'earth',
    ...(pendingAdoption && { pending_adoption: true }), build_origin: origin, layers, start_layer: stages[first] ?? null, recompute: stages.slice(first), temporary_seed: temporary }
}
