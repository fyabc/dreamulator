import { describe, expect, it } from 'vitest'
import { readSource, sourceText, type SourceField } from './parameterYaml'

const field: SourceField = { id: 'pressure', path: ['planets', 0, 'atmosphere', 'surface_pressure_atm'],
  label: 'Pressure', editable: true, value: 1, valid: n => n > 0 }
const grid: SourceField = { ...field, id: 'cells', path: ['num_nodes'], value: 50000, valid: Number.isSafeInteger }
const tilt: SourceField = { ...field, id: 'tilt', path: ['planets', 0, 'axial_tilt_deg'], value: 23.4 }
describe('formal parameter YAML excerpts', () => {
  it('round-trips form drafts and returns only changed numbers', () => {
    const fields = [field, tilt]
    const text = sourceText(fields)
    expect(readSource(text, fields)).toEqual({ changes: {} })
    expect(readSource(text.replace('atm: 1', 'atm: 1.25'), fields)).toEqual({ changes: { pressure: 1.25 } })
    expect(readSource(text.replace('atm: 1', 'atm: 0'), fields)).toMatchObject({ error: 'range' })
    expect(readSource(text.replace('atm: 1', 'atm: 2'), [{ ...field, editable: false }, tilt])).toMatchObject({ error: 'readonly' })
    expect(readSource(sourceText([field]), fields)).toMatchObject({ error: 'structure' })
  })

  it('accepts a nested grid key, rejecting structural changes and invalid scalars', () => {
    const nested = { ...grid, path: ['terrain', 'num_nodes'] }
    expect(readSource('terrain: {num_nodes: 70000}', [nested])).toEqual({ changes: { cells: 70000 } })
    for (const text of ['num_nodes: 4.5', 'num_nodes: "1"', 'num_nodes: .inf', 'num_nodes: .NaN',
      'num_nodes: &n 5', 'num_nodes: !tag 9', 'num_nodes: 6\nnum_nodes: 4', 'seed: 1', '',
      'num_nodes: 9\nseed: 2', 'num_nodes: 9\nextra: {}', 'num_nodes: 9\n---\nfoo: 2']) {
      expect(readSource(text, [grid]), text).toHaveProperty('error')
    }
  })
})
