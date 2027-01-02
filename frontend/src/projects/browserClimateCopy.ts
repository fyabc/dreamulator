import { AdoptionError } from './adoptionError'
import { remainingStorage } from './projectIO'
import { busy, startBrowserBuild, useBrowserBuild } from './browserBuildTask'
import { missingWorldFeatures } from './browserBuildSupport'
import { climatePin, jsonBlob, pinMetadata, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import type { browserTrialForCopy } from '../playground/browserEbm'
import type { LocalProject } from './elevationProject'
import { terrainPinned, terrainPinPath } from './buildOrigin'
import { copyRevision, getProject, updateProject } from './projectStore'
import { browserBuildResources, runBuildWorker } from './runBrowserWorldBuild'
import { gridRules, trialCellLimit } from './worldCreation'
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
  const product = maps[0]?.terrain_product
  const native = product?.authority === 'cube' && (product.face_pixels ?? Infinity) <= gridRules.browserMaxTerrainFace
  if (missingWorldFeatures(true).length || maps.length !== 1 || !maps[0].simulation_grid ||
    maps[0].simulation_grid.num_cells > trialCellLimit ||
    (!native && product?.authority !== 'simulation' && product?.authority !== 'retained')) {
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

type FastTrial = ReturnType<typeof browserTrialForCopy>
type EpsTrial = { planet: string; archive: Blob }

export async function saveClimateCopy(source: LocalProject, identity: CopyIdentity, estimate: number, trial?: FastTrial | EpsTrial,
  target?: { root: LocalProject; name: string; parent: string | null }) {
  const current = await getProject(source.id)
  if (!current || copyRevision(current) !== copyRevision(target?.root ?? source)) throw new Error('stale')
  if (!target && estimate > (await remainingStorage() ?? Infinity)) throw new Error('capacity')
  if (busy(useBrowserBuild.getState().task)) throw new Error('busy')
  const branch = target && await (await import('./browserBranches')).newBranch(current, target.name,
    'climate', target.parent, trial && 'archive' in trial ? 'gcm' : 'engine')
  let failure: unknown
  const saved = await startBrowserBuild(identity.id, identity.name, async (signal, progress) => {
    try {
      const copy = branch ? { ...source } : await copyBuildInputs(source, identity)
      const snapshot = await readCreationSnapshot(copy.creationSnapshot!)
      const terrain = await browserBaseline(source)
      if (trial && source.build?.inputHash !== await sha256(source.creationSnapshot!)) throw new Error('stale')
      if (trial && 'archive' in trial) {
        const inputs = await runBuildWorker({ ...browserBuildResources(), ...terrain,
          inputHash: '', prepareEps: trial }, signal, progress)
        for (const [path, file] of inputs) snapshot.files.set(path, file)
        copy.creationSnapshot = await writeCreationSnapshot(copy.id, snapshot.files)
      } else if (trial) {
        const mesh = terrain.files.get(`maps/${trial.planet}/mesh/cvt_mesh.msgpack.gz`)
        if (!mesh || await sha256(mesh) !== trial.inputs.mesh_sha256) throw new Error('stale')
        snapshot.files.delete(climatePin)
        snapshot.files.delete(pinMetadata)
        const { axial_tilt_deg, rotation_period_days } = trial.inputs.forcing
        snapshot.files.set('layers/climate/input/climate_forcing.yaml',
          jsonBlob({ solver: 'orogen', axial_tilt_deg, rotation_period_days }))
        copy.creationSnapshot = await writeCreationSnapshot(copy.id, snapshot.files)
      }
      const inputHash = await sha256(copy.creationSnapshot!)
      const build = await runBuildWorker({ ...browserBuildResources(),
        id: copy.id, files: snapshot.files, inputHash, terrain, adoption: trial ? 'climate' : undefined }, signal, progress)
      signal.throwIfAborted()
      await checkBuild(copy.id, build)
      if (trial && 'inputs' in trial) {
        for (const period of ['monthly', 'yearly'] as const) {
          const result = build.files.get(`maps/${trial.planet}/climate/climate_${period}.msgpack`)
          if (!result || await sha256(result) !== await sha256(trial[period])) throw new Error('trial_source_changed')
        }
      }
      signal.throwIfAborted()
      if (branch) {
        const { branchDelta, shareProducts } = await import('./branchFiles')
        branch.inputs = await branchDelta(source.creationSnapshot!, copy.creationSnapshot!)
        branch.build = await shareProducts(current, build)
        signal.throwIfAborted()
        await (await import('./browserBranches')).commitBranches(current, [...current.branches ?? [], branch])
      } else await publishReviewedCopy(source, { ...copy, build })
      if (!trial) return build
      const name = branch?.name ?? null
      try {
        const { finishAdoption } = await import('./climateRecovery')
        return await finishAdoption(copy.id, name, build.savedAt)(signal, progress)
      } catch (error) {
        throw new AdoptionError(copy.id, name, error)
      }
    } catch (error) {
      failure = error
      throw error
    }
  }, 0, undefined, 'copy', { branch: branch?.name, start_layer: 'climate' })
  if (!saved) throw failure ?? new Error('cancelled')
  return identity.id
}
