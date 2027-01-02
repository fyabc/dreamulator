import { beforeEach, expect, it, vi } from 'vitest'
import { finishAdoption } from './climateRecovery'
import type { BrowserWorldBuild, LocalProject } from './elevationProject'
import { writeCreationSnapshot } from './creationSnapshot'
import { authorProject, commitBranches } from './browserBranches'
import { schedulePlan, verifyReuse } from './browserSchedule'
import { runBuildWorker } from './runBrowserWorldBuild'
import { updateProject } from './projectStore'

vi.mock('./browserBranches', () => ({ authorProject: vi.fn(), commitBranches: vi.fn() }))
vi.mock('./browserSchedule', async original => ({
  ...await original<typeof import('./browserSchedule')>(), schedulePlan: vi.fn(), verifyReuse: vi.fn(),
}))
vi.mock('./projectStore', () => ({ updateProject: vi.fn(), copyRevision: (root: LocalProject) => root.updatedAt }))
vi.mock('./runBrowserWorldBuild', () => ({ runBuildWorker: vi.fn(), browserBuildResources: () => ({}) }))
vi.mock('./worldDataIntegrity', () => ({ checkBuild: vi.fn() }))

const saved: BrowserWorldBuild = { inputHash: 'verified', files: new Map(), savedAt: 'first', maps: {} }
const complete = { ...saved, savedAt: 'second' }
const root: LocalProject = { id: 'test', name: 'Test', layers: [], updatedAt: 1, build: saved }
const resume = () => finishAdoption(root.id, null, saved.savedAt)(new AbortController().signal, vi.fn())

beforeEach(async () => {
  vi.resetAllMocks()
  root.creationSnapshot = await writeCreationSnapshot(root.id, new Map([['world.yaml', new Blob(['{}'])]]))
  vi.mocked(authorProject).mockResolvedValue(root)
  vi.mocked(schedulePlan).mockResolvedValue({ branch: null, fork_layer: null, read_only: false, layers: [],
    pending_adoption: true, start_layer: 'ecology', recompute: ['ecology', 'civilization'] })
  vi.mocked(verifyReuse).mockResolvedValue(true)
  vi.mocked(runBuildWorker).mockResolvedValue(complete)
})

it('keeps the checkpoint when a later attempt fails and retries only the two downstream engines', async () => {
  vi.mocked(runBuildWorker).mockRejectedValueOnce(new Error('ecology failed'))
  await expect(resume()).rejects.toThrow('ecology failed')
  expect(updateProject).not.toHaveBeenCalled()
  await expect(resume()).resolves.toBe(complete)
  expect(vi.mocked(runBuildWorker).mock.calls.map(([request]) => request.adoption)).toEqual(['ecology', 'ecology'])
  const publish = vi.mocked(updateProject).mock.calls[0][1]
  expect(publish(root).build).toBe(complete)
  expect(() => publish({ ...root, updatedAt: 2 })).toThrow('stale')
})

it('does not send modified or superseded products to the worker', async () => {
  vi.mocked(verifyReuse).mockResolvedValueOnce(false)
  await expect(resume()).rejects.toThrow('stale')
  vi.mocked(authorProject).mockResolvedValueOnce({ ...root, build: complete })
  await expect(resume()).rejects.toThrow('stale')
  expect(runBuildWorker).not.toHaveBeenCalled()
  expect(updateProject).not.toHaveBeenCalled()
})

it('only replaces the selected branch and keeps its parent intact', async () => {
  const row = { name: 'wet', parent: null, inputs: new Map(), fork_layer: 'climate' as const,
    climate_source: 'engine' as const, created: '2027-01-01', build: saved }
  const project = { ...root, branches: [row, { ...row, name: 'dry' }] }
  vi.mocked(authorProject).mockResolvedValue(project)
  await finishAdoption(root.id, row.name, saved.savedAt)(new AbortController().signal, vi.fn())
  const [prior, rows] = vi.mocked(commitBranches).mock.calls[0]
  expect(prior).toBe(project)
  expect(rows.map(b => b.build?.savedAt)).toEqual(['second', 'first'])
  expect(project.build).toBe(saved)
  expect(updateProject).not.toHaveBeenCalled()
})
