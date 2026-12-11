import { describe, expect, it } from 'vitest'
import { localRequest, methodSupported, refinementMethods, resolveMethod } from './refinementOptions'

describe('refinement form', () => {
  it('gives each backend only the methods its pipeline implements', () => {
    expect(refinementMethods.filter(method => methodSupported('local', method))).toEqual(['redraw', 'blend', 'hydrology'])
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
    // "Enhanced" is browser only; the local form always has a default.
    expect(resolveMethod('local', 'enhanced', null)).toEqual({ method: 'redraw', follow: 'redraw' })
  })

  it('leaves blank settings to the server and sends blend settings only for a blend', () => {
    const world = { kind: 'world', world: 'demo', planet: 'satellite_demo', branch: null, lat: 1, lon: 2, span_km: 100 } as const
    const redraw = localRequest({ ...world }, { method: 'redraw', inputPx: null, nativeKm: 30, wavelengthKm: 120, riverThreshold: 9000 })
    expect(redraw).toMatchObject({ kind: 'world', input_px: 512, mode: 'redraw', river_threshold: 9000 })
    expect(redraw.native_resolution_km).toBeUndefined()
    expect(redraw.preserve_wavelength_km).toBeUndefined()
    const blend = localRequest({ ...world }, { method: 'blend', inputPx: 1024, nativeKm: 30, wavelengthKm: 120, riverThreshold: null })
    expect(blend).toMatchObject({ input_px: 1024, mode: 'blend', native_resolution_km: 30, preserve_wavelength_km: 120 })
    expect(blend.river_threshold).toBeUndefined()
    expect(localRequest({ ...world }, { method: 'blend', inputPx: null, nativeKm: null, wavelengthKm: null, riverThreshold: null }).native_resolution_km)
      .toBeUndefined()
    // A saved region map has its own grid: no grid size is sent.
    expect(localRequest({ kind: 'pack', pack: 'coast' }, { method: 'hydrology', inputPx: 512, nativeKm: null, wavelengthKm: null, riverThreshold: 7 }))
      .toEqual({ kind: 'pack', pack: 'coast', mode: 'hydrology', river_threshold: 7 })
  })
})
