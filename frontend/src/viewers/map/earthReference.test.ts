import { expect, it } from 'vitest'
import { earthReference, loadEarthReference } from './earthReference'
import { scalarValue } from './scalarLayers'
import type { VoronoiCell } from './types'

// The first dynamic import transforms the complete observation grids on a cold Vite cache.
it('uses the same loaded observations for Earth heatmaps and point inspection', { timeout: 15_000 }, async () => {
  const cell = { lat: 38, lon: -9, temperature_C: 18, precipitation_mm: 560, elevation: 25 } as VoronoiCell
  expect(scalarValue('temperature', cell, 0)).toBe(18)
  expect(earthReference).toThrow('observation grids')
  const obs = await loadEarthReference()
  expect(earthReference()).toBe(obs)
  expect(scalarValue('temperatureError', cell, 0)).toBe(18 - obs.observedTempAt(38, -9))
  expect(scalarValue('precipitationError', cell, 0)).toBe(560 - obs.observedPrecipAt(38, -9))
  expect(scalarValue('pressureError', cell, 0, Float32Array.of(7), 0, 11))
    .toBe(7 - obs.observedSlpAnomAt(38, -9, 1))
  expect([...obs.observedWindAt(38, -9), ...obs.observedCurrentAt(38, -9)].every(Number.isFinite)).toBe(true)
})
