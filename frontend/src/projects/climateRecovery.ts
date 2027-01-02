import { startBrowserBuild } from './browserBuildTask'
import { buildSource, schedulePlan, verifyReuse } from './browserSchedule'
import { authorProject, commitBranches } from './browserBranches'
import { shareProducts } from './branchFiles'
import { readCreationSnapshot } from './creationSnapshot'
import { copyRevision, updateProject } from './projectStore'
import { browserBuildResources, runBuildWorker } from './runBrowserWorldBuild'
import { checkBuild } from './worldDataIntegrity'

type Execute = Parameters<typeof startBrowserBuild>[2]

// Initial adoption and later retries consume the same durable, pinned climate.
// Only the worker sees intermediate ecology or civilization writes.
export function finishAdoption(id: string, branch: string | null, savedAt: string): Execute {
  return async (signal, progress) => {
    const root = await authorProject(id)
    const source = await buildSource(root, branch)
    const { project, row } = source
    const saved = project.build
    if (!saved || saved.savedAt !== savedAt || !(await schedulePlan(source)).pending_adoption ||
        !await verifyReuse(saved, signal)) throw new Error('stale')
    await checkBuild(id, saved)
    const { files } = await readCreationSnapshot(project.creationSnapshot!)
    const reuse = saved.files
    for (const path of reuse.keys()) {
      if (path !== 'build_profile.json' && !/^(maps\/[\w-]+\/[\w./-]+|layers\/(astronomy|geological|climate)\/derived\/[\w.-]+)$/.test(path)) {
        throw new Error('stale')
      }
    }
    const build = await runBuildWorker({ ...browserBuildResources(), id, files, reuse,
      adoption: 'ecology', inputHash: saved.inputHash }, signal, progress)
    await checkBuild(id, build)
    signal.throwIfAborted()
    if (row) {
      const shared = await shareProducts(root, build)
      signal.throwIfAborted()
      await commitBranches(root, root.branches!.map(b => b === row ? { ...b, build: shared } : b))
    } else {
      await updateProject(id, current => {
        if (current.published || copyRevision(current) !== copyRevision(root)) throw new Error('stale')
        return { ...current, build }
      })
    }
    return build
  }
}

export async function retryAdoption(id: string, branch: string | null, savedAt: string) {
  const ok = await startBrowserBuild(id, branch ?? id, finishAdoption(id, branch, savedAt),
    0, undefined, 'copy', { branch: branch ?? undefined, start_layer: 'ecology' })
  if (!ok) throw new Error('climate_downstream_failed')
}
