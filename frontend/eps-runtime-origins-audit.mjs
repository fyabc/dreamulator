import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { buildEpsWorkerBundle, epsSharedRuntimeSources } from './eps-worker-bundle-audit.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const inventoryPath = new URL('./eps-runtime-origins.json', import.meta.url)

export function verifyEpsRuntimeOrigins(audit, inventory) {
  if (inventory.formatVersion !== 1 || !Array.isArray(inventory.groups) || !inventory.groups.length) {
    throw new Error('Expected version 1 of the EPS runtime provenance inventory')
  }
  const byModule = {}
  const groupIds = new Set()
  for (const { id, files, basis, implementation } of inventory.groups) {
    if (typeof id !== 'string' || !/^[a-z][a-z-]+$/.test(id) || groupIds.has(id)
      || !Array.isArray(files) || !files.length
      || typeof basis !== 'string' || !basis.trim() || typeof implementation !== 'string' || !implementation.trim()) {
      throw new Error(`Invalid or duplicate EPS provenance group: ${id}`)
    }
    groupIds.add(id)
    for (const file of files) {
      const shared = epsSharedRuntimeSources.includes(file)
      if (!shared &&
        (typeof file !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]*(?:\.worker)?\.ts$/.test(file))) {
        throw new Error(`Invalid EPS provenance filename: ${file}`)
      }
      const path = shared ? file : `src/eps/${file}`
      if (Object.hasOwn(byModule, path)) throw new Error(`Duplicate EPS runtime provenance: ${path}`)
      byModule[path] = id
    }
  }

  const modules = Object.keys(audit.modules).sort()
  const missing = modules.filter(path => !Object.hasOwn(byModule, path))
  const unused = Object.keys(byModule).filter(path => !Object.hasOwn(audit.modules, path)).sort()
  if (missing.length || unused.length) {
    throw new Error(`EPS provenance coverage differs from the worker build (missing: ${missing.join(', ') || 'none'}; unused: ${unused.join(', ') || 'none'})`)
  }
  const chunks = new Map(audit.chunks.map(chunk => [chunk.file, chunk]))
  function entryModules(chunk, visited = new Set()) {
    if (visited.has(chunk.file)) return []
    visited.add(chunk.file)
    const imported = chunk.imports.flatMap(file => {
      const dependency = chunks.get(file)
      if (!dependency) throw new Error(`EPS provenance audit is missing chunk ${file}`)
      return entryModules(dependency, visited)
    })
    return [...chunk.modules, ...imported]
  }
  const entries = Object.fromEntries(audit.chunks.filter(chunk => chunk.entry !== null).map(chunk => [
    chunk.entry, [...new Set(entryModules(chunk))].sort(),
  ]))
  return { entries, modules: Object.fromEntries(modules.map(path => [path, { sha256: audit.modules[path], group: byModule[path] }])) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inventory = await readFile(inventoryPath)
  const build = await buildEpsWorkerBundle()
  const coverage = verifyEpsRuntimeOrigins(build.audit, JSON.parse(inventory.toString('utf8')))
  console.log(JSON.stringify({ formatVersion: 1, workerAuditSha256: build.sha256,
    runtimeOriginsSha256: sha256(inventory), viteVersion: build.audit.viteVersion, ...coverage }, null, 2))
}
