import { beforeEach, expect, it, vi } from 'vitest'
import { jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import type { LocalProject } from './elevationProject'
import { createProjectCopy, reviewProjectCopy } from './projectCopy'
import { addProject, readForCopy } from './projectStore'

vi.mock('./projectStore', () => ({
  readForCopy: vi.fn(), copyRevision: () => 'original',
  addProject: vi.fn(async (project: LocalProject) => project.id),
}))

const climate = 'layers/climate/input/weather.yaml'
const target = { name: 'independent', title: 'Independent' }
let source: LocalProject

beforeEach(async () => {
  vi.clearAllMocks()
  const files = new Map([['world.yaml', jsonBlob({ metadata: { name: 'source' } })], [climate, jsonBlob({ rain: 1 })]])
  source = { id: 'source', name: 'Source', updatedAt: 4, layers: [], workingFolder: true,
    creationSnapshot: await writeCreationSnapshot('source', files),
    history: new Map([['entry', new Blob(['frozen'])]]),
    branches: [{ name: 'dry', parent: null, created: '2026-12-01', fork_layer: 'climate',
      climate_source: 'engine', inputs: new Map([[climate, jsonBlob({ rain: 0 })]]) }] }
  vi.mocked(readForCopy).mockResolvedValue({ source, revision: 'first' })
})

it('uses effective branch inputs without removing the branch or retaining a folder binding', async () => {
  const { revision, branches } = await reviewProjectCopy('source', 'dry', false)
  expect(branches).toBe(1)
  await createProjectCopy('source', 'dry', { ...target, revision, full: false }, [])
  const [copy, guard] = vi.mocked(addProject).mock.calls[0]
  expect(guard?.storedRevision).toBe('first')
  expect(copy.branches ?? copy.history ?? copy.workingFolder).toBeUndefined()
  const snap = await readCreationSnapshot(copy.creationSnapshot!)
  expect(await snap.parse(climate)).toEqual({ rain: 0 })
  expect((await snap.parse('world.yaml')).metadata.name).toBe(target.name)
  expect(source.branches).toHaveLength(1)
  expect(await (await readCreationSnapshot(source.creationSnapshot!)).parse(climate)).toEqual({ rain: 1 })
})

it('keeps history and branches in a full independent project', async () => {
  const { revision } = await reviewProjectCopy('source', null, true)
  await createProjectCopy('source', null, { ...target, revision, full: true }, [])
  const [copy] = vi.mocked(addProject).mock.calls[0]
  expect(copy.workingFolder).toBeUndefined()
  expect(copy.branches?.[0].name).toBe('dry')
  expect(await copy.history?.get('entry')?.text()).toBe('frozen')
})

it('binds confirmation to scope and source revision and protects published names', async () => {
  const { revision } = await reviewProjectCopy('source', null, false)
  const req = { ...target, revision, full: false }
  await expect(reviewProjectCopy('source', 'dry', true)).rejects.toThrow('branch')
  await expect(createProjectCopy('source', 'dry', req, [])).rejects.toThrow('stale')
  await expect(createProjectCopy('source', null, req, ['Independent'])).rejects.toThrow('exists')
  vi.mocked(readForCopy).mockResolvedValue({ source, revision: 'second' })
  await expect(createProjectCopy('source', null, req, [])).rejects.toThrow('stale')
  expect(addProject).not.toHaveBeenCalled()
})

it.each([false, true])('preserves the current or stale build status (stale=%s)', async stale => {
  const inputHash = stale ? '0'.repeat(64) : await sha256(source.creationSnapshot!)
  source.build = { inputHash, savedAt: '2026-12-01', maps: {},
    files: new Map([['build_profile.json', jsonBlob({ world: source.id })]]) }
  const { revision } = await reviewProjectCopy('source', null, true)
  await createProjectCopy('source', null, { ...target, revision, full: true }, [])
  const [copy] = vi.mocked(addProject).mock.calls[0]
  expect(JSON.parse(await copy.build!.files.get('build_profile.json')!.text()).world).toBe(target.name)
  expect(copy.build?.inputHash === await sha256(copy.creationSnapshot!)).toBe(!stale)
  expect(source.build.inputHash).toBe(inputHash)
})
