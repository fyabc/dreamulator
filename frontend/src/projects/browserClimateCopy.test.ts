import { expect, it, vi } from 'vitest'
import { canEditPinned } from './worldParameters'
import { browserBaseline, checkBrowserTerrain, climateCopyEstimate, saveClimateCopy } from './browserClimateCopy'
import { jsonBlob, writeCreationSnapshot } from './creationSnapshot'
import type { LocalProject } from './elevationProject'
import { getProject } from './projectStore'
import { runBuildWorker } from './runBrowserWorldBuild'

vi.mock('./runBrowserWorldBuild', () => ({ runBuildWorker: vi.fn() }))
vi.mock('./projectStore', async importOriginal => ({
  ...await importOriginal<typeof import('./projectStore')>(), getProject: vi.fn(),
}))

const id = 'baseline'
const source: LocalProject = { id, name: 'Coast', layers: [], updatedAt: 1,
  build: { inputHash: '', savedAt: '', maps: {}, files: new Map() } }

it('only mounts the baseline and original inputs, even for a previously pinned project', async () => {
  const creationSnapshot = await writeCreationSnapshot(id, new Map([['world.yaml', jsonBlob({})]]))
  const keep = ['layers/astronomy/derived/build-origin.json', 'layers/geological/derived/terrain-pin.json',
    'maps/planet/map.yaml', 'maps/planet/terrain/exchange.png', 'maps/planet/mesh/cvt_mesh.msgpack.gz',
    'maps/planet/geology/plates.json']
  const skip = ['maps/planet/climate/climate_monthly.npz', 'maps/planet/refinement/index.json',
    'layers/civilization/derived/settlements.json', 'maps/planet/terrain/../../world.yaml']
  const files = new Map([...keep, ...skip].map(path => [path, new Blob(['x'])]))
  const project = { ...source, creationSnapshot, build: { ...source.build!, files } }
  const baseline = await browserBaseline(project)
  expect([...baseline.files.keys()]).toEqual(['world.yaml', ...keep])
  expect(climateCopyEstimate(project, 100)).toBe(100 + files.size)
})

it('refuses missing evidence, stale copies and oversized projects before starting a worker', async () => {
  await expect(checkBrowserTerrain(source, new AbortController().signal)).resolves.toEqual({
    status: 'unknown', step: 'origin',
  })
  const target = { id: 'copy', name: 'Copy' }
  vi.mocked(getProject).mockResolvedValueOnce({ ...source, documentsUpdatedAt: 2 })
  await expect(saveClimateCopy(source, target, 1)).rejects.toThrow('stale')
  vi.mocked(getProject).mockResolvedValueOnce(source)
  vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1000, usage: 900 }) } })
  try { await expect(saveClimateCopy(source, target, 101)).rejects.toThrow('capacity') }
  finally { vi.unstubAllGlobals() }
  expect(runBuildWorker).not.toHaveBeenCalled()
})

it('locks all shared astronomical and geological inputs but leaves climate-only fields editable', () => {
  for (const id of ['planet.albedo', 'planet.rotation_period_days', 'planet.axial_tilt_deg', 'unknown']) {
    expect(canEditPinned(id), id).toBe(false)
  }
  for (const id of ['planet.co2_mole_fraction', 'planet.surface_pressure_atm', 'planet.substellar_longitude_at_epoch_deg']) {
    expect(canEditPinned(id), id).toBe(true)
  }
})
