import { parse } from 'yaml'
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

function planetTemplate() {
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
  return { path, source, template } as const
}

it.each([['material', 'cortial2019'], ['cortial2019', 'material']] as const)(
  'preserves the %s template and supports a %s override', async (original, alternate) => {
    const { template } = planetTemplate()
    const { info } = template
    const terrain = 'layers/geological/input/terrain_config.yaml'
    const config = `plates:\n  plate_algorithm: ${original} # quick\n  num_plates: 80\n`
    const earthlike = { ...template,
      info: { ...info, plate_algorithm: original, material_section: 'plates' },
      inputs: { ...template.inputs, [terrain]: config } }
    const base = { id: 'coast', template: 'example', title: 'Coast', seed: 42 }
    const stamp = new Date().toISOString()
    const named = await readCreationSnapshot(await exportStarterWorld({ ...base, naming: 'syllabic' }, earthlike, stamp))
    expect(await named.parse('layers/civilization/input/settlement_config.yaml')).toEqual({ naming: 'syllabic' })
    const defaults = await readCreationSnapshot(await exportStarterWorld(base, earthlike, stamp))
    expect(await defaults.files.get(terrain)?.text()).toBe(config)
    const trial = await readCreationSnapshot(await exportStarterWorld(
      { ...base, plate_algorithm: alternate }, earthlike, stamp))
    expect(await trial.files.get(terrain)?.text()).toBe(config.replace(original, alternate))
    expect(earthlike.inputs[terrain]).toBe(config)
    await expect(exportStarterWorld({ ...base, plate_algorithm: alternate },
      { ...earthlike, info: { ...earthlike.info, material_section: undefined } }, stamp)).rejects.toThrow('Unsupported')
  })

it('edits only the chosen scalars of the first planet and preserves template comments', async () => {
  const { path, source, template } = planetTemplate()
  const save = (parameters: Record<string, number>) => exportStarterWorld(
    { id: 'mars', template: 'example', title: 'Example', seed: 42, parameters }, template, new Date().toISOString())
  const snapshot = await readCreationSnapshot(await save({ [pressure]: 1.25, [water]: 0.5 }))
  expect(await snapshot.files.get(path)?.text()).toBe(source.replace('0.708', '0.5').replace('atm: 1,', 'atm: 1.25,'))
  expect(template.inputs[path]).toBe(source)
  await expect(save({ [pressure]: -1 })).rejects.toThrow()
  await expect(save({ 'planet.mass': 9 })).rejects.toThrow()
  await expect(save({ [rotation]: 1.5 })).rejects.toThrow()
})

it('displays ppm, reserves other gases and balances nitrogen in a new world', async () => {
  const key = 'planet.co2_mole_fraction'
  const input = { ...defaults, [key]: 0.0004 }
  const available = creationFields(input, false, 0.79)
  expect(creationChanges(available, input, { [key]: '800000' })).toBeNull()
  const parameters = creationChanges(available, input, { [key]: '800' })!
  expect(parameters).toEqual({ [key]: 0.0008 })
  const { template, source, path } = planetTemplate()
  template.info.parameter_defaults = input
  const inputs = { [path]: source.replace('O2: 0.21', 'O2: 0.21, CO2: 0.0004, N2: 0.7896') }
  const snapshot = await readCreationSnapshot(await exportStarterWorld(
    { id: 'gas', template: 'example', title: 'Gas', seed: 0, parameters }, { ...template, inputs }, new Date().toISOString()))
  expect(await snapshot.files.get(path)?.text()).toContain('O2: 0.21, CO2: 0.0008, N2: 0.7892')
})

it('preserves absent CO2 until explicitly adding it to a template with nitrogen', async () => {
  const key = 'planet.co2_mole_fraction'
  const input = { ...defaults, 'planet.o2_mole_fraction': 0.21 }
  const available = creationFields(input, false, 0.79)
  expect(creationChanges(available, input, {})).toEqual({})
  expect(creationChanges(available, input, { [key]: '0' })).toEqual({ [key]: 0 })
  const parameters = creationChanges(available, input, { [key]: '400', 'planet.o2_mole_fraction': '0.23' })!
  const { template, source, path } = planetTemplate()
  const info = { ...template.info, parameter_defaults: input, co2_budget: 0.79 }
  const inputs = { [path]: source.replace('O2: 0.21', 'O2: 0.21, N2: 0.79') }
  const snapshot = await readCreationSnapshot(await exportStarterWorld(
    { id: 'gas', template: 'example', title: 'Gas', seed: 0, parameters }, { ...template, info, inputs }, new Date().toISOString()))
  const planet = parse(await snapshot.files.get(path)!.text())
  expect(planet.planets[0].atmosphere.composition).toEqual({ O2: 0.23, N2: 0.7696, CO2: 0.0004 })
})
