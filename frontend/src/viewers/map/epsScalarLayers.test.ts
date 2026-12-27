import { describe, expect, it } from 'vitest'
import type { EpsLiveFrame, EpsMeanFrame } from '../../playground/epsLiveClimate'
import { epsLayerDiagnostics, epsMapDiagnosticPlanes } from '../../eps/mapDiagnostics'
import { epsMapFieldLabel, epsHydrologyValues, epsLayerFields, epsMapFieldScale, epsScalarScale, hasEpsMapField } from './epsScalarLayers'
import { scalarScale } from './scalarLayers'

const rainRate = Float32Array.of(1.5)
const monthlyRain = Float32Array.of(75)
const seaLevelPressure = Float32Array.of(1013)

describe('EPS toolbar labels', () => {
  it.each(epsLayerDiagnostics)('keeps a full description for the compact %s control', field => {
    expect(epsMapFieldLabel(field, true)).toBe(`playground:epsPreview.diagnostics.shortFields.${field}`)
    expect(epsMapFieldLabel(field)).toBe(`playground:epsPreview.diagnostics.fields.${field}`)
  })
})

describe('EPS precipitation and pressure map fields', () => {
  it('reads live rates and period totals from their own snapshots', () => {
    const instant = { kind: 'instantaneous', precipitationMmPerDay: rainRate } as EpsLiveFrame
    const mean = { kind: 'mean', surfaceClimate: { precipitationMm: monthlyRain,
      seaLevelPressureHpa: seaLevelPressure } } as EpsMeanFrame
    expect(epsHydrologyValues(instant, 'precipitation')).toBe(rainRate)
    expect(epsHydrologyValues(instant, 'slp')).toBeUndefined()
    expect(epsHydrologyValues(mean, 'precipitation')).toBe(monthlyRain)
    expect(epsHydrologyValues(mean, 'slp')).toBe(seaLevelPressure)
  })

  it('preserves the formal accumulated-rain palettes and centres pressure on the configured world', () => {
    expect(epsScalarScale('precipitation', 'current')).toMatchObject({ max: 20, unit: 'mm/day', log: true })
    expect(epsScalarScale('precipitation', 'monthly')).toEqual(scalarScale('precipitation', true))
    expect(epsScalarScale('precipitation', 'annual')).toEqual(scalarScale('precipitation', false))
    const { min, max } = epsScalarScale('slp', 'monthly', 150_000)
    expect((min + max) / 2).toBeCloseTo(1500)
  })

  it('offers every stored diagnostic once and defaults water cycle to total precipitation', () => {
    const fields = Object.values(epsLayerFields).flat()
    expect(new Set(fields).size).toBe(fields.length)
    for (const { field } of epsMapDiagnosticPlanes) expect(fields).toContain(field)
    expect(epsLayerFields.precipitation).toEqual(['precipitation', 'convectivePrecipitation', 'largeScalePrecipitation', 'evaporation', 'runoff'])
    expect(epsMapFieldScale('precipitation', 'monthly').unit).toBe('mm')
    expect(epsMapFieldScale('convectivePrecipitation', 'monthly').unit).toBe('mm/day')
  })

  it('can expose the standard fields of an older checkpoint while diagnostics await samples', () => {
    const instant = { kind: 'instantaneous', precipitationMmPerDay: rainRate } as EpsLiveFrame
    expect(hasEpsMapField(instant, 'precipitation')).toBe(true)
    expect(hasEpsMapField(instant, 'convectivePrecipitation')).toBe(false)
    expect(hasEpsMapField(instant, 'surfacePressure')).toBe(false)
  })
})
