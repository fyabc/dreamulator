import { expect, it } from 'vitest'
import cases from './worldCreation.cases.json'
import { creationRules, isCreationSeed, precisionError, resolveStarter, simulationCells, validCells, type StarterInput } from './worldCreation'

it.each(cases)('applies the shared world creation cases %#', ({ input, ok, title }) => {
  const resolve = () => resolveStarter(input as StarterInput)
  if (!ok) {
    expect(resolve).toThrow('Invalid starter settings')
    return
  }
  const result = resolve()
  expect(result.template).toBe(input.template ?? 'earthlike')
  expect(result.title).toBe(title ?? input.id)
  expect(isCreationSeed(result.seed)).toBe(true)
  if (input.seed !== undefined) expect(result.seed).toBe(input.seed)
})

it('counts trimmed Unicode code points and preserves explicit zero', () => {
  const title = '🌏'.repeat(creationRules.titleMaxLength)
  const input = { id: 'ocean', seed: 0, title: ' ' + title + ' ' }
  expect(resolveStarter(input)).toEqual({ ...input, title, template: 'earthlike' })
  expect(() => resolveStarter({ ...input, title: title + 'a' })).toThrow()
})

it('keeps template defaults unless a single valid grid choice is provided', () => {
  const input = { id: 'test', seed: 0 }
  expect(resolveStarter(input).num_cells).toBeUndefined()
  expect(resolveStarter({ ...input, quality: 'standard' }).num_cells).toBe(153600)
  expect(resolveStarter({ ...input, quality: 'draft' }).num_cells).toBe(55296)
  expect(() => resolveStarter({ ...input, quality: 'draft', num_cells: 100 })).toThrow()
  for (const cells of [100, 12345, 200000]) expect(validCells(cells)).toBe(true)
  for (const num_cells of [99, 221185, NaN, 400.2]) expect(() => resolveStarter({ ...input, num_cells })).toThrow()
})

it('shares cube presets across all creation paths', () => {
  const input = { id: 'test', seed: 42, plate_algorithm: 'material' as const }
  expect(resolveStarter({ ...input, quality: 'fine' }, true).num_cells).toBe(221184)
  expect(resolveStarter({ ...input, quality: 'fine' }).num_cells).toBe(221184)
  expect(resolveStarter({ ...input, quality: 'draft' }, true).num_cells).toBe(55296)
  expect(resolveStarter({ ...input, quality: 'standard' }, true).num_cells).toBe(153600)
  expect(resolveStarter({ ...input, num_cells: 221184 }, true).num_cells).toBe(221184)
  expect(() => resolveStarter({ ...input, num_cells: 200000 }, true)).toThrow()
  expect(resolveStarter({ ...input, num_cells: 221184 }).num_cells).toBe(221184)
})

it('checks only the rasters the selected build produces', () => {
  const profile = { mode: 'generated' as const, truth_min_cells: 100000, truth_width: 8191, truth_height: 4096,
    exchange_width: 1536, exchange_height: 768, exchange_error: null, truth_error: 'truth' }
  expect(precisionError(profile, 99999, false)).toBeNull()
  expect(precisionError(profile, 100000, false)).toBe('truth')
  expect(precisionError(profile, 200000, true)).toBe('truth')
  expect(precisionError({ ...profile, exchange_error: 'exchange' }, 50000, true)).toBe('exchange')
  expect(precisionError({ ...profile, mode: 'imported' }, 200000, false)).toBeNull()
})

it('rounds custom budgets to cube faces without preset aliases', () => {
  expect(simulationCells(50000)).toBe(6 * 92 ** 2)
  expect(simulationCells(200000)).toBe(6 * 182 ** 2)
})
