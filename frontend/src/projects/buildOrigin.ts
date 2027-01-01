import contract from '../../../src/dreamulator/build_revisions.json' with { type: 'json' }
import type { BuildPlan, ProtectedOperation } from '../api/buildJobs'
import { record, type BrowserWorldBuild } from './elevationProject'

export type BuildOrigin = NonNullable<BuildPlan['build_origin']>

export const terrainPinPath = 'layers/geological/derived/terrain-pin.json'
export const terrainPinned = (build?: BrowserWorldBuild) => !!build?.files.has(terrainPinPath)
export const usesTerrain = (consumers: readonly string[]) =>
  consumers.some(layer => Object.prototype.hasOwnProperty.call(contract.terrain_reuse, layer))

// Match the compact, sorted UTF-8 JSON written by build_origin.py.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (!record(value)) return JSON.stringify(value)
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
}

export async function browserBuildOrigin(build?: BrowserWorldBuild): Promise<BuildOrigin> {
  const versions = new Set<string>()
  const blocked: string[] = []
  const writers = Object.keys(contract.writers) as ProtectedOperation[]
  const incompatible = new Set<ProtectedOperation>()
  if (build) {
    for (const [name, algorithm] of Object.entries(contract.algorithms)) {
      const file = build.files.get('layers/' + name + '/derived/build-origin.json')
      if (!file) continue
      try {
        if (file.size > 1024 * 1024) throw new Error('Oversized build origin')
        const data: unknown = JSON.parse(await file.text())
        if (!record(data) || data.layer !== name) throw new Error('Invalid layer')
        const { revision, ...payload } = data
        const bytes = new TextEncoder().encode(canonical(payload))
        const hash = await crypto.subtle.digest('SHA-256', bytes)
        if (Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('') !== revision) {
          throw new Error('Invalid build origin')
        }
        if (typeof data.software === 'string' && data.software.length <= 64) versions.add(data.software)
        if (data.format !== contract.format || data.algorithm !== algorithm) {
          blocked.push(name)
          continue
        }
        for (const key of writers) {
          const rule = contract.writers[key]
          if (rule.owner !== name) continue
          const saved = data.writers === undefined ? {} : data.writers
          if (!record(saved) || (key in saved ? saved[key] : 1) !== rule.revision) incompatible.add(key)
        }
      } catch {
        blocked.push(name)
      }
    }
  }
  const pinned = terrainPinned(build)
    ? Object.keys(contract.terrain_reuse) : []
  blocked.push(...pinned)
  const operations = writers.filter(key => {
    const rule = contract.writers[key]
    return incompatible.has(key) || rule.layers.some(layer => blocked.includes(layer)) ||
      ('requires' in rule && rule.requires.some(required => incompatible.has(required as ProtectedOperation)))
  })
  const layers = Object.keys(contract.algorithms).filter(name =>
    blocked.includes(name) || [...incompatible].some(key => contract.writers[key].owner === name))
  return { versions: [...versions].sort(), protected_layers: layers,
    ...(pinned.length ? { pinned_layers: pinned } : {}),
    ...(operations.length ? { protected_operations: operations } : {}) }
}
