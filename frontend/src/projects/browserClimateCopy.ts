import { busy, startBrowserBuild, useBrowserBuild } from './browserBuildTask'
import { missingWorldFeatures } from './browserBuildSupport'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import { maxProjectBytes, type LocalProject } from './elevationProject'
import { terrainPinned, terrainPinPath } from './buildOrigin'
import { copyRevision, getProject, updateProject } from './projectStore'
import { browserBuildResources, runBuildWorker } from './runBrowserWorldBuild'
import { trialCellLimit } from './worldCreation'
import { checkBuild } from './worldDataIntegrity'
import { copyBuildInputs, publishReviewedCopy, type CopyIdentity } from './worldImport'
import type { TerrainReuse } from './worldUpgrade'

export function climateCopyEstimate(source: LocalProject, inputBytes: number) {
  let bytes = inputBytes
  if (source.build) for (const file of source.build.files.values()) bytes += file.size
  return bytes
}

// Only immutable inputs and the baseline evidence enter the disposable filesystem.
// Python checks the recorded hashes and removes downstream columns from the packed grid.
export async function browserBaseline(source: LocalProject) {
  if (source.published || !source.creationSnapshot || !source.build) throw new Error('unavailable')
  const snapshot = await readCreationSnapshot(source.creationSnapshot)
  if (snapshot.id !== source.id) throw new Error('stale')
  const files = snapshot.files
  for (const [path, file] of source.build.files) {
    if (/^layers\/(astronomy|geological)\/derived\/[\w.-]+$/.test(path) ||
        /^maps\/[\w-]+\/(map\.yaml|mesh\/cvt_mesh\.msgpack\.gz|(?:geology|terrain)\/[\w.-]+)$/.test(path)) {
      files.set(path, file)
    }
  }
  return { id: source.id, files }
}

export async function checkBrowserTerrain(source: LocalProject, signal: AbortSignal): Promise<TerrainReuse> {
  const maps = Object.values(source.build?.maps ?? {})
  if (!source.build || !source.build.files.has('layers/geological/derived/build-origin.json')) {
    return { status: 'unknown', step: 'origin' }
  }
  if (missingWorldFeatures(true).length || maps.length !== 1 || !maps[0].simulation_grid ||
    maps[0].simulation_grid.num_cells > trialCellLimit || maps[0].terrain_product?.authority !== 'simulation') {
    return { status: 'unsupported', step: 'grid' }
  }
  if (busy(useBrowserBuild.getState().task)) throw new Error('busy')
  const inputs = await browserBaseline(source)
  return runBuildWorker({ ...browserBuildResources(), ...inputs, inputHash: '', checkOnly: true },
    signal, () => {})
}

export async function setBrowserTerrainPin(id: string, pinned: boolean, revision: string) {
  const source = await getProject(id)
  if (!source?.build || source.published || id === 'earth') throw new Error('unavailable')
  const report = await checkBrowserTerrain(source, new AbortController().signal)
  if (report.status !== 'ready' || !report.pin_json || report.pin_revision !== revision ||
      report.pinned !== !pinned) throw new Error('stale')
  const payload = report.pin_json
  await updateProject(id, current => {
    const { build } = current
    if (busy(useBrowserBuild.getState().task)) throw new Error('busy')
    if (!build || current.published || terrainPinned(build) === pinned ||
        copyRevision(current) !== copyRevision(source)) throw new Error('stale')
    const files = new Map(build.files)
    if (pinned) files.set(terrainPinPath, new Blob([payload], { type: 'application/json' }))
    else files.delete(terrainPinPath)
    return { ...current, build: { ...build, files } }
  })
  return { pinned }
}

export async function saveClimateCopy(source: LocalProject, identity: CopyIdentity, estimate: number) {
  const current = await getProject(source.id)
  if (!current || copyRevision(current) !== copyRevision(source)) throw new Error('stale')
  if (estimate > maxProjectBytes) throw new Error('capacity')
  if (busy(useBrowserBuild.getState().task)) throw new Error('busy')
  let failure: unknown
  const saved = await startBrowserBuild(identity.id, identity.name, async (signal, progress) => {
    try {
      const copy = await copyBuildInputs(source, identity)
      const snapshot = await readCreationSnapshot(copy.creationSnapshot!)
      const terrain = await browserBaseline(source)
      const inputHash = await sha256(copy.creationSnapshot!)
      const build = await runBuildWorker({ ...browserBuildResources(),
        id: copy.id, files: snapshot.files, inputHash, terrain }, signal, progress)
      signal.throwIfAborted()
      await checkBuild(copy.id, build)
      await publishReviewedCopy(source, { ...copy, build })
      return build
    } catch (error) {
      failure = error
      throw error
    }
  }, 0, undefined, 'copy')
  if (!saved) throw failure ?? new Error('cancelled')
  return identity.id
}
