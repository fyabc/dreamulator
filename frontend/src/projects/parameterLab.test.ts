import { describe, expect, it } from 'vitest'
import { branchDelta, branchView, checkPlanetOverrides, inheritPlanetChanges, type LocalBranch } from './branchFiles'
import { climatePin, jsonBlob, readCreationSnapshot, writeCreationSnapshot } from './creationSnapshot'
import type { LocalProject } from './elevationProject'
import { prepareLabDraft, readLocalLab, type LabDraft } from './parameterLab'
import { epsPath } from '../eps/surfaceSettings'
import { terrainPinPath } from './buildOrigin'
import { parse } from 'yaml'

const planets = 'layers/geological/input/planets.yaml'
const tilt = 'planet.axial_tilt_deg'
const spin = 'planet.rotation_period_days'
const pressure = 'planet.surface_pressure_atm'
const defaults = { num_cells: 153600, min_cells: 100, max_cells: 221184,
  climate_fields: { [tilt]: 'axial_tilt_deg', [spin]: 'rotation_period_days' },
  planet: { albedo: 0.3, rotation_period_days: 1 } }
const revision = { world: '10', climate: '10' }
const row = (id: string) => ({ id, name: id, axial_tilt_deg: 20, rotation_period_days: 1, albedo: 0.3,
  atmosphere: { surface_pressure_atm: 1, composition: { N2: 0.8, O2: 0.2 } } })
const branch = (inputs: Map<string, Blob>, layer = 'climate'): LocalBranch => ({
  inputs, name: 'test', parent: null, created: '2027-01-01', climate_source: 'engine', fork_layer: layer,
})
async function fixture(reference = false): Promise<LocalProject> {
  const files = new Map([['world.yaml', jsonBlob({ reference_anchor: reference })],
    [planets, jsonBlob({ planets: [row('a'), row('b')] })],
    [epsPath, jsonBlob({ planets: [{ id: 'b', mixed_layer_depth_m: 18 }] })],
    ['layers/geological/input/terrain_config.yaml', jsonBlob({ num_nodes: 153600 })]])
  return { id: 'sample', name: 'Sample', updatedAt: 10, layers: [], creationSnapshot: await writeCreationSnapshot('sample', files) }
}

describe('formal browser parameter edits', () => {
  it.each([true, false])('inherits sibling files in nested forks (grid first: %s)', async gridFirst => {
    const root = await fixture()
    const grid: LabDraft = { world: {}, grid: { revision: '10', num_cells: 55296 } }
    const planet = { world: { [tilt]: 33, [pressure]: 1.2 }, revision }
    const forks = gridFirst ? [grid, planet] : [planet, grid]
    let parent: string | null = null
    root.branches = []
    for (const [index, draft] of forks.entries()) {
      const edit = await prepareLabDraft(root, parent, 'a', defaults, draft, true)
      const inputs = await branchDelta(edit.previous, edit.archive)
      expect(inputs.size).toBe(1)
      const name = 'fork' + index
      root.branches.push({ ...branch(inputs, edit.start_layer), parent, name })
      parent = name
    }
    const state = await readLocalLab(root, parent, 'a', defaults)
    expect(state.parameters.find(field => field.id === tilt)?.value).toBe(33)
    expect(state.parameters.find(field => field.id === pressure)?.value).toBe(1.2)
    const view = await branchView(root, parent)
    const snapshot = await readCreationSnapshot(view.creationSnapshot!)
    expect(parse(await snapshot.files.get('layers/geological/input/terrain_config.yaml')!.text()).num_nodes).toBe(55296)
    const original = await readLocalLab(root, null, 'a', defaults)
    expect(original.parameters.find(field => field.id === tilt)?.value).toBe(20)
  })

  it('locates planets and EPS rows independently by ID, including missing EPS rows', async () => {
    const root = await fixture()
    const next = await prepareLabDraft(root, null, 'b', defaults, { revision,
      world: { [tilt]: 12, 'eps.mixed_layer_depth_m': 22, 'planet.o2_mole_fraction': 0.3 } }, false)
    const files = (await readCreationSnapshot(next.archive)).files
    const data = parse(await files.get(planets)!.text()).planets
    expect(data[0]).toEqual(row('a'))
    expect(data[1].axial_tilt_deg).toBe(12)
    expect(data[1].atmosphere.composition.N2).toBeCloseTo(0.7)
    const added = await prepareLabDraft({ ...root, creationSnapshot: next.archive }, null, 'a', defaults,
      { revision, world: { 'eps.mixed_layer_depth_m': 42 } }, false)
    const eps = (await readCreationSnapshot(added.archive)).files.get(epsPath)!
    expect(parse(await eps.text()).planets).toEqual([{ id: 'b', mixed_layer_depth_m: 22 }, { id: 'a', mixed_layer_depth_m: 42 }])
    await expect(readLocalLab(root, null, 'unknown', defaults)).rejects.toThrow()
    await expect(readLocalLab(root, null, 'b', defaults, 'climate')).rejects.toThrow()
  })

  it('commits a grid and two independent tilt values using the earliest consumer', async () => {
    const root = await fixture()
    const draft = { world: { [tilt]: 30 }, climate: { [tilt]: 40 }, revision, grid: { revision: '10', num_cells: 55296 } }
    const result = await prepareLabDraft(root, null, 'a', defaults, draft, true)
    expect(result.start_layer).toBe('astronomy')
    const copy = { ...root, branches: [branch(await branchDelta(result.previous, result.archive), result.start_layer)] }
    const value = async (name: string | null, scope: 'world' | 'climate') =>
      (await readLocalLab(copy, name, 'a', defaults, scope)).parameters.find(field => field.id === tilt)?.value
    expect(await value('test', 'world')).toBe(30)
    expect(await value('test', 'climate')).toBe(40)
    expect(await value(null, 'climate')).toBe(20)
    const invalid: Partial<LabDraft>[] = [{ revision: { ...revision, climate: 'old' } }, { grid: { ...draft.grid, revision: 'old' } },
      { climate: { [pressure]: 1 } }, { climate: { [spin]: 0 } }]
    for (const change of invalid) {
      await expect(prepareLabDraft(root, null, 'a', defaults, { ...draft, ...change }, true)).rejects.toThrow()
    }
  })

  it('allows only climate consumers in a climate branch and rejects forged earlier inputs', async () => {
    const root = await fixture()
    const next = await prepareLabDraft(root, null, 'a', defaults, { world: { [pressure]: 1.2 }, revision }, true)
    expect(next.start_layer).toBe('climate')
    const inputs = await branchDelta(next.previous, next.archive)
    root.branches = [branch(inputs)]
    const original = (await readCreationSnapshot(next.previous)).files.get(planets)
    await checkPlanetOverrides(root.branches, original)
    await expect(prepareLabDraft(root, 'test', 'a', defaults, { world: { [tilt]: 32 }, revision }, false)).rejects.toThrow()
    const override = await prepareLabDraft(root, 'test', 'a', defaults, { world: {}, climate: { [tilt]: 32 }, revision }, false)
    expect(override.start_layer).toBe('climate')
    const parent = await prepareLabDraft(root, null, 'a', defaults, { world: { [tilt]: 43 }, revision }, false)
    const branches = await inheritPlanetChanges(root, null, parent.archive)
    const updated = { ...root, creationSnapshot: parent.archive, branches }
    await checkPlanetOverrides(branches!, (await readCreationSnapshot(parent.archive)).files.get(planets))
    const lab = await readLocalLab(updated, 'test', 'a', defaults)
    expect(lab.parameters.find(item => item.id === tilt)?.value).toBe(43)
    expect(lab.parameters.find(item => item.id === pressure)?.value).toBe(1.2)
    inputs.set(planets, jsonBlob({ planets: [{ ...row('a'), axial_tilt_deg: 99 }, row('b')] }))
    await expect(checkPlanetOverrides(root.branches, original)).rejects.toThrow()
  })

  it('respects reference, terrain and GCM locks', async () => {
    const root = await fixture()
    const draft = { world: { [tilt]: 40 }, revision }
    await expect(prepareLabDraft(await fixture(true), null, 'a', defaults, draft, false)).rejects.toThrow()
    root.branches = [{ ...branch(new Map([[climatePin, new Blob()]])), climate_source: 'gcm' }]
    await expect(prepareLabDraft(root, 'test', 'a', defaults, { world: {}, climate: draft.world, revision }, false)).rejects.toThrow()
    root.build = { files: new Map([[terrainPinPath, new Blob()]]), savedAt: '', inputHash: '', maps: {} }
    await expect(prepareLabDraft(root, null, 'a', defaults, draft, false)).rejects.toThrow()
  })
})
