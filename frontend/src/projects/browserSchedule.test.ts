import { describe, expect, it } from 'vitest'
import type { BuildPlan } from '../api/buildJobs'
import type { BrowserWorldBuild, LocalProject } from './elevationProject'
import { jsonBlob, sha256 } from './creationSnapshot'
import { buildProof } from './buildProof'
import { buildSource, parseBuildSeed, schedulePlan, stages, startIndex, verifyReuse } from './browserSchedule'

function plan(start_layer: string | null): BuildPlan {
  return { branch: null, fork_layer: null, read_only: false, layers: [], start_layer, recompute: [] }
}

describe('browser build scheduling', () => {
  it('limits reuse to a verified prefix, even with a requested start', () => {
    const clean = plan(null)
    expect(startIndex(clean, {})).toBe(stages.length)
    expect(stages[startIndex(clean, { start_layer: 'ecology' })]).toBe('ecology')
    expect(stages[startIndex(plan('climate'), { start_layer: 'civilization' })]).toBe('climate')
    expect(startIndex(clean, { force: true })).toBe(0)
    expect(startIndex(clean, { seed: 0 })).toBe(0)
    const branch = { ...clean, fork_layer: 'climate', branch: 'air' }
    expect(stages[startIndex(branch, { force: true })]).toBe('climate')
    expect(stages[startIndex(branch, { seed: 0 })]).toBe('climate')
    expect(stages[startIndex({ ...branch, start_layer: 'geological' }, { seed: 0 })]).toBe('geological')
    expect(() => startIndex(clean, { seed: 0, start_layer: 'invalid' })).toThrow()
    expect(stages[startIndex({ ...branch, start_layer: 'geological' }, { force: true })]).toBe('geological')
    expect(() => startIndex(clean, { start_layer: 'missing' })).toThrow()
    expect(() => startIndex(clean, { seed: -1 })).toThrow()
  })

  it('keeps each owner’s active seed and refreshes a child after its parent changes seed', async () => {
    const build = (seed?: number, inherited?: Record<string, number>): BrowserWorldBuild => ({
      maps: {}, savedAt: 'now', inputHash: 'hash',
      files: new Map([['build_profile.json', jsonBlob({ temporary_seed: seed, inherited_seeds: inherited })]]),
    })
    const common = { created: '2027-01-02', inputs: new Map<string, Blob>(), climate_source: 'engine' as const }
    const root: LocalProject = { id: 'test', name: 'Test', updatedAt: 1, layers: [], creationSnapshot: new Blob(),
      build: build(0), branches: [
        { ...common, name: 'land', fork_layer: 'geological', parent: null, build: build(7, { astronomy: 0 }) },
        { ...common, name: 'air', fork_layer: 'climate', parent: 'land', build: build(8, { astronomy: 0, geological: 7 }) },
      ] }
    const current = await buildSource(root, 'air')
    expect(current.inheritedSeeds).toEqual({ astronomy: 0, geological: 7 })
    expect(current.usingParent).toBe(false)
    root.build = build()
    const changed = await buildSource(root, 'air')
    expect(changed.inheritedSeeds).toEqual({ geological: 7 })
    expect(changed.usingParent).toBe(true)
  })

  it('distinguishes seed zero from automatic and rejects rounded or fractional values', () => {
    expect(parseBuildSeed('')).toBeUndefined()
    expect(parseBuildSeed('0')).toBe(0)
    for (const text of ['-1', '1.5', '1e4', '9007199254740993']) expect(parseBuildSeed(text)).toBeNull()
  })

  it('checks the actual file set, content and cancellation before reuse', async () => {
    const files = new Map(stages.map(layer => ['layers/' + layer + '/derived/build-origin.json', jsonBlob({ layer })]))
    const path = 'maps/terra/mesh/cvt_mesh.msgpack.gz'
    files.set(path, new Blob(['data']))
    const world = jsonBlob({ seed: { seed: 42 } })
    const cache = await buildProof(files, world)
    files.set('build_profile.json', jsonBlob({ browser_cache: cache }))
    const build: BrowserWorldBuild = { files, maps: {}, savedAt: 'now', inputHash: await sha256(world) }
    const signal = new AbortController().signal
    expect(await verifyReuse(build, signal)).toBe(true)
    const controller = new AbortController()
    controller.abort()
    await expect(verifyReuse(build, controller.signal)).rejects.toThrow()
    files.set(path, new Blob(['edit']))
    expect(await verifyReuse(build, signal)).toBe(false)
    files.delete(path)
    expect(await verifyReuse(build, signal)).toBe(false)
  })

  it('only accepts a pinned climate checkpoint with a valid prefix and unchanged products', async () => {
    const creationSnapshot = new Blob(['archive'])
    const files = new Map(stages.slice(0, 3).map(layer => ['layers/' + layer + '/derived/build-origin.json', jsonBlob({ layer })]))
    const path = 'layers/geological/derived/terrain-pin.json'
    files.set(path, jsonBlob({}))
    const cache = await buildProof(files, creationSnapshot)
    const build = { maps: {}, files, inputHash: await sha256(creationSnapshot), savedAt: 'now' }
    const root: LocalProject = { id: 'test', name: 'Test', updatedAt: 1, layers: [], creationSnapshot, build }
    const signal = new AbortController().signal
    const profile = { browser_cache: cache, engines: [{ layer: 'climate', success: true }] }
    files.set('build_profile.json', jsonBlob(profile))
    expect(await verifyReuse(build, signal)).toBe(false)
    files.set('build_profile.json', jsonBlob({ ...profile, pending_from: 'ecology' }))
    expect(await verifyReuse(build, signal)).toBe(true)
    expect((await schedulePlan(await buildSource(root))).recompute).toEqual(['ecology', 'civilization'])
    root.creationSnapshot = new Blob(['other'])
    expect((await schedulePlan(await buildSource(root))).pending_adoption).toBeFalsy()
    files.set(path, jsonBlob({ changed: true }))
    expect(await verifyReuse(build, signal)).toBe(false)
    files.delete(path)
    expect(await verifyReuse(build, signal)).toBe(false)
  })

  it('never treats a legacy build as current based only on the archive hash', async () => {
    const creationSnapshot = new Blob(['archive'])
    const root: LocalProject = { id: 'test', name: 'Test', updatedAt: 1, layers: [], creationSnapshot }
    const absent = await schedulePlan(await buildSource(root))
    expect(absent.recompute).toEqual(stages)
    root.build = { maps: {}, files: new Map(), inputHash: await sha256(creationSnapshot), savedAt: 'now' }
    const unverified = await schedulePlan(await buildSource(root))
    expect(unverified.layers.every(layer => layer.derived_fresh === 'unverified')).toBe(true)
    expect(unverified.start_layer).toBe(stages[0])
  })
})
