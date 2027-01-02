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
    expect(stages[startIndex({ ...branch, start_layer: 'geological' }, { force: true })]).toBe('geological')
    expect(() => startIndex(clean, { start_layer: 'missing' })).toThrow()
    expect(() => startIndex(clean, { seed: -1 })).toThrow()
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
