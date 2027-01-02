import { expect, it } from 'vitest'
import { readConfig, writeConfig } from './creationConfig'
import { tilt } from './creationParameters'
import type { TemplateInfo } from './starterWorld'
import { cubeCells } from './worldCreation'

const text = { zh: '', en: '' }
const templates: TemplateInfo[] = [{
  id: 'earthlike', title: text, description: text, material_section: 'plates', plate_algorithm: 'material',
  num_nodes: 153600, precision: { mode: 'generated', exchange_width: 1536, exchange_height: 768,
    truth_width: 8192, truth_height: 4096, truth_min_cells: 0, material_face_pixels: 2560, terrain_face_pixels: 2560,
    exchange_error: null, truth_error: null },
  parameter_defaults: { [tilt]: 23 }, presets: { seasons: { title: text, values: { [tilt]: 40 } } },
}]

it('round-trips the creation request and keeps native resolution and seed zero', () => {
  const input = { id: 'alpha', title: 'A', seed: 0, template: 'earthlike', parameters: { [tilt]: 36 } }
  const json = writeConfig(input)
  expect(JSON.parse(json).name).toBe('alpha')
  expect(JSON.parse(json).id).toBeUndefined()
  const { settings, draft, native } = readConfig(json, templates)
  expect(native).toBe(true)
  expect(settings).toMatchObject({ id: 'alpha', seed: 0, truth_face_pixels: 2560, num_cells: cubeCells('standard') })
  expect(draft[tilt]).toBe('36')
})

it('expands CLI presets before overrides', () => {
  const config = { name: 'alpha', preset: 'seasons', quality: 'draft', truth_face_pixels: 640 }
  const preset = readConfig(JSON.stringify(config), templates)
  expect(preset.draft[tilt]).toBe('40')
  expect(preset.settings.num_cells).toBe(cubeCells('draft'))
  expect(readConfig(JSON.stringify({ ...config, parameters: { [tilt]: 8 } }), templates).draft[tilt]).toBe('8')
})

it.each([{ template: 'missing' }, { quality: 'high' }, { preset: 'constructor' }, { unexpected: 1 },
  { parameters: { mystery: 2 } }, { parameters: { [tilt]: 999 } }, { num_cells: 10000 },
  { truth_face_pixels: 12 }, { quality: 'draft', num_cells: 55296 }])('rejects %o without dropping fields', value => {
  expect(() => readConfig(JSON.stringify({ name: 'alpha', ...value }), templates)).toThrow()
})
