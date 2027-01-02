import { branchChain, branchView, layers, type LocalBranch } from './branchFiles'
import { browserBuildOrigin } from './buildOrigin'
import { verifyReuse } from './browserSchedule'
import { readCreationSnapshot, sha256 } from './creationSnapshot'
import { record, type BrowserWorldBuild, type LocalProject } from './elevationProject'
import type { ReadOnlyFiles } from './projectReader'
import { readStoredBuild } from './worldDataArchive'
import { BackupIntegrityError, readBackupJson } from './worldDataIntegrity'

const profile = 'build_profile.json'

// Only a verified native restore carries this index. A directory listing, file
// timestamp, or a build profile with timings alone is not evidence of reuse.
async function portableBuild(files: ReadOnlyFiles, project: LocalProject, branch?: LocalBranch) {
  const prefix = branch ? 'branches/' + branch.name + '/' : ''
  const header = await files.file(prefix + profile)
  if (!header || header.size > 2 ** 21) return
  const data = await readBackupJson(header, profile)
  if (!record(data) || data.world !== project.id || data.branch !== (branch?.name ?? null)) return
  const cache = data.browser_cache
  if (!record(cache) || !record(cache.inputs) || !record(cache.outputs) || !record(cache.maps)) return
  const chain = branchChain(project.branches ?? [], branch?.name).reverse()
  if (!Array.isArray(cache.chain) || chain.length !== cache.chain.length) return
  for (const [index, item] of chain.entries()) {
    const row = cache.chain[index]
    const metadata = await files.file('branches/' + item.name + '/branch.yaml')
    if (!Array.isArray(row) || row[0] !== item.name || !metadata || row[1] !== await sha256(metadata)) return
  }
  const view = await branchView(project, branch?.name, false)
  const snapshot = view.creationSnapshot!
  const inputs = (await readCreationSnapshot(snapshot)).files
  if (await sha256(inputs.get('world.yaml')!) !== cache.world) return
  const authored = [...inputs.keys()].filter(key => key === 'browser-creation.json' || /^layers\/[a-z]+\/input\//.test(key))
  if (authored.length !== Object.keys(cache.inputs).length) return
  for (const path of authored) if (cache.inputs[path] !== await sha256(inputs.get(path)!)) return

  const entries = new Map([['build/' + profile, header]])
  const keys = Object.keys(cache.outputs)
  if (keys.length > 4096) return
  for (const key of keys) {
    if (!/^(layers\/[a-z]+\/derived\/[\w.-]+|maps\/[\w-]+\/[\w./-]+)$/.test(key) ||
        key.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.'))) return
    // A missing branch-owned file must not be silently replaced with a parent's copy.
    let owner = prefix
    if (branch && key.startsWith('layers/')) {
      const layer = layers.indexOf(key.split('/')[1])
      const scope = chain.find(item => layers.indexOf(item.fork_layer) <= layer)
      owner = scope ? 'branches/' + scope.name + '/' : ''
    }
    const file = owner ? await files.file(owner + key) : project.build?.files.get(key) ?? await files.file(key)
    if (!file) return
    entries.set('build/' + key, file)
  }
  const build = await readStoredBuild(project.id, { maps: cache.maps, savedAt: cache.savedAt,
    inputHash: await sha256(snapshot) }, entries)
  if ((await browserBuildOrigin(build)).protected_layers.length ||
      !await verifyReuse(build, new AbortController().signal)) return
  return build
}

export async function restorePortableBuilds(files: ReadOnlyFiles, project: LocalProject) {
  async function read(branch?: LocalBranch): Promise<BrowserWorldBuild | undefined> {
    try { return await portableBuild(files, project, branch) }
    catch (error) {
      // An optional cache can fail verification without invalidating authored files.
      if (!(error instanceof BackupIntegrityError)) throw error
    }
  }
  project.build = await read()
  if (!project.build) return
  for (const branch of project.branches ?? []) branch.build = await read(branch)
}
