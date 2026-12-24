import { describe, expect, it } from 'vitest'
import { localRequest, methodSupported, refinementMethods, resolveMethod, type LocalRefinementForm } from './refinementOptions'

const WORLD = { kind: 'world', world: 'demo', planet: 'satellite_demo', branch: null, lat: 1, lon: 2, span_km: 100 } as const
const form = (settings: Partial<LocalRefinementForm>): LocalRefinementForm =>
  ({ method: 'redraw', inputPx: null, nativeKm: null, wavelengthKm: null, riverThreshold: null, gain: null, seed: null, ...settings })

describe('refinement form', () => {
  it('gives each backend only the methods its pipeline implements', () => {
    expect(refinementMethods.filter(method => methodSupported('local', method))).toEqual(['redraw', 'enhanced', 'blend', 'hydrology'])
    // The browser pipeline computes no rivers.
    expect(refinementMethods.filter(method => methodSupported('webgpu', method))).toEqual(['redraw', 'enhanced', 'blend'])
  })

  it('runs the chosen method and otherwise follows the recommendation', () => {
    expect(resolveMethod('webgpu', 'blend', 'redraw')).toEqual({ method: 'blend', follow: 'redraw' })
    expect(resolveMethod('webgpu', null, 'redraw')).toEqual({ method: 'redraw', follow: 'redraw' })
    expect(resolveMethod('webgpu', null, null)).toEqual({ method: null, follow: null })
  })

  it('keeps a choice the active backend cannot run for a backend that can', () => {
    // "Hydrology" is local only: the browser form falls back to the default and restores it on return.
    expect(resolveMethod('webgpu', 'hydrology', 'redraw')).toEqual({ method: 'redraw', follow: 'redraw' })
    expect(resolveMethod('local', 'hydrology', null)).toEqual({ method: 'hydrology', follow: 'redraw' })
    expect(resolveMethod('local', null, 'hydrology')).toEqual({ method: 'redraw', follow: 'redraw' })
    // Every other method runs on both backends; the local form always has a default.
    expect(resolveMethod('local', 'enhanced', null)).toEqual({ method: 'enhanced', follow: 'redraw' })
  })

  it('leaves blank settings to the server and sends blend settings only for a blend', () => {
    const redraw = localRequest({ ...WORLD }, form({ inputPx: null, nativeKm: 30, wavelengthKm: 120, riverThreshold: 9000 }))
    expect(redraw).toMatchObject({ kind: 'world', input_px: 512, mode: 'redraw' })
    expect(redraw.river_threshold).toBeUndefined()
    expect(redraw.native_resolution_km).toBeUndefined()
    expect(redraw.preserve_wavelength_km).toBeUndefined()
    expect(redraw.residual_gain).toBeUndefined()
    expect(redraw.seed).toBeUndefined()
    const blend = localRequest({ ...WORLD }, form({ method: 'blend', inputPx: 1024, nativeKm: 30, wavelengthKm: 120 }))
    expect(blend).toMatchObject({ input_px: 1024, mode: 'blend', native_resolution_km: 30, preserve_wavelength_km: 120 })
    expect(blend.river_threshold).toBeUndefined()
    expect(localRequest({ ...WORLD }, form({ method: 'blend' })).native_resolution_km).toBeUndefined()
    // A saved region map has its own grid: no grid size is sent.
    expect(localRequest({ kind: 'pack', pack: 'coast' }, form({ method: 'hydrology', inputPx: 512, riverThreshold: 7 })))
      .toEqual({ kind: 'pack', pack: 'coast', mode: 'hydrology', river_threshold: 7 })
  })

  it('runs "enhanced" as a redraw with the detail gain, as in the browser', () => {
    // Blank runs the default of the browser form; a plain redraw has no gain.
    const blank = localRequest({ ...WORLD }, form({ method: 'enhanced' }))
    expect(blank).toMatchObject({ mode: 'redraw', residual_gain: 2 })
    expect(localRequest({ ...WORLD }, form({ method: 'enhanced', gain: 1.5 }))).toMatchObject({ mode: 'redraw', residual_gain: 1.5 })
    expect(localRequest({ ...WORLD }, form({ method: 'redraw', gain: 2.5 })).residual_gain).toBeUndefined()
  })

  it('sends the seed for every method that loads the model and none for hydrology', () => {
    for (const method of ['redraw', 'enhanced', 'blend'] as const) {
      expect(localRequest({ kind: 'pack', pack: 'coast' }, form({ method, seed: 7 })).seed).toBe(7)
    }
    expect(localRequest({ kind: 'pack', pack: 'coast' }, form({ method: 'redraw' })).seed).toBeUndefined()
    expect(localRequest({ kind: 'pack', pack: 'coast' }, form({ method: 'hydrology', seed: 7 }))).toEqual({ kind: 'pack', pack: 'coast', mode: 'hydrology' })
  })
})
