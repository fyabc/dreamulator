import { expect, it } from 'vitest'
import { readCreationSnapshot } from './creationSnapshot'
import { creationChanges, creationFields, heightmapDefaults, rotation, tilt, water } from './creationParameters'
import { exportStarterWorld, type TemplateInfo } from './starterWorld'

const pressure = 'planet.surface_pressure_atm'
const defaults = { [water]: 0.708, [rotation]: 1, [pressure]: 1, [tilt]: 23.44 }
const fields = creationFields(defaults, false)

it('exposes only authored fields, validates the draft and omits unchanged values', () => {
  expect(fields.map(spec => spec.id).sort()).toEqual(Object.keys(defaults).sort())
  expect(creationChanges(fields, defaults, { [water]: '0.708' })).toEqual({})
  expect(creationChanges(fields, defaults, { [water]: '0.85', [pressure]: '1.2' }))
    .toEqual({ [water]: 0.85, [pressure]: 1.2 })
  for (const [key, value] of [[rotation, '0'], [tilt, ''], [pressure, 'NaN'], [water, '1.1']]) {
    expect(creationChanges(fields, defaults, { [key]: value })).toBeNull()
  }
})

it('respects the heightmap calculation limits and leaves its coastline alone', () => {
  const subset = creationFields(heightmapDefaults, true)
  expect(subset.map(spec => spec.id).sort()).toEqual([rotation, tilt].sort())
  expect(creationChanges(subset, heightmapDefaults, { [tilt]: '91' })).toBeNull()
  expect(creationChanges(subset, heightmapDefaults, { [rotation]: '0.001' })).toBeNull()
  expect(creationChanges(subset, heightmapDefaults, { [tilt]: '90' })).toEqual({ [tilt]: 90 })
})

it('edits only the chosen scalars of the first planet and preserves template comments', async () => {
  const path = 'layers/geological/input/planets.yaml'
  const source = 'planets:\n  - id: gaia\n    custom: 42\n    hydrosphere: {water_coverage: 0.708} # land\n' +
    '    atmosphere: {surface_pressure_atm: 1, composition: {O2: 0.21}}\n  - id: moon\n    mass: 0.02\n'
  const title = { zh: '示例', en: 'Example' }
  const info: TemplateInfo = {
    id: 'example', title, description: title, parameter_defaults: defaults, presets: {},
    plate_algorithm: 'material', num_nodes: 2048, precision: {
      mode: 'generated', exchange_width: 1536, exchange_height: 768, truth_width: 8192, truth_height: 4096,
      truth_min_cells: null, exchange_error: null, truth_error: null,
    },
  }
  const template = { root: { metadata: { tags: [] }, layers: {}, planet_ids: ['gaia', 'moon'] },
    info, inputs: { [path]: source } }
  const save = (parameters: Record<string, number>) => exportStarterWorld(
    { id: 'mars', template: 'example', title: 'Example', seed: 42, parameters }, template, new Date().toISOString())
  const snapshot = await readCreationSnapshot(await save({ [pressure]: 1.25, [water]: 0.5 }))
  expect(await snapshot.files.get(path)?.text()).toBe(source.replace('0.708', '0.5').replace('atm: 1,', 'atm: 1.25,'))
  expect(template.inputs[path]).toBe(source)
  await expect(save({ [pressure]: -1 })).rejects.toThrow()
  await expect(save({ 'planet.mass': 9 })).rejects.toThrow()
  await expect(save({ [rotation]: 1.5 })).rejects.toThrow()
})
