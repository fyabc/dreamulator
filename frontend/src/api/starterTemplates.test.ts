import { afterEach, expect, it, vi } from 'vitest'
import { readCreationSnapshot } from '../projects/creationSnapshot'
import { staticApi } from './staticClient'

const { addProject } = vi.hoisted(() => ({ addProject: vi.fn().mockResolvedValue('demo-test') }))
vi.mock('../projects/projectStore', () => ({ addProject }))

afterEach(() => vi.unstubAllGlobals())

it('rejects stale exports and saves the exact inputs displayed for a newly registered template', async () => {
  const info = { id: 'island', title: { en: 'Island', zh: '海岛' }, description: { en: 'An island', zh: '一座岛' },
    parameter_defaults: {}, presets: {}, plate_algorithm: 'material', num_nodes: 45678, precision: { mode: 'generated', exchange_error: null } }
  const terrain = 'layers/geological/input/terrain_config.yaml'
  const entry = { root: { metadata: { tags: [] }, planet_ids: ['gaia'], layers: {} },
    inputs: { [terrain]: 'terrain:\n  num_nodes: 45678\n' } }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ island: entry }))
    .mockResolvedValueOnce(Response.json({ island: { ...entry, info } }))
    .mockResolvedValueOnce(Response.json([]))
  vi.stubGlobal('fetch', fetch)
  await expect(staticApi.listTemplates()).rejects.toThrow('Invalid starter template export')
  await expect(staticApi.listTemplates()).resolves.toEqual([info])
  const settings = { id: 'demo-test', title: 'Island', template: 'island', seed: 42 }
  await expect(staticApi.saveStarterWorld({ ...settings, template: 'constructor' })).rejects.toThrow('Unknown')
  await staticApi.saveStarterWorld(settings)
  const snapshot = await readCreationSnapshot(addProject.mock.calls[0][0].creationSnapshot)
  expect(await snapshot.files.get(terrain)?.text()).toBe(entry.inputs[terrain])
  expect(fetch).toHaveBeenCalledTimes(3)
})
