import { describe, expect, it } from 'vitest'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import { classifyUccMain, uccDownscaleSettings, uccRasterPixels } from './uccDownscale'
import { UCC_COLORS } from './utils/colorScales'

const binDays = 30.4375
const temperature = new Float64Array(12).fill(21)
const rain = new Float64Array(12).fill(25)
const rules = { profile: 'ucc-v2', hamonBinFactor: 29.8 * 12 * 0.6108 * binDays, freezeThresholdC: 0 } as const

function matchesColor(pixels: Uint8Array | null, i: number, key: string) {
  const color = Number.parseInt(UCC_COLORS[key].slice(1), 16)
  expect(pixels?.slice(i * 4, i * 4 + 4)).toEqual(new Uint8Array([color >> 16, color >> 8, color, 255]))
}

describe('UCC classification downscaling', () => {
  it('keeps the versioned supply split and declared accumulation window', () => {
    expect(classifyUccMain(temperature, rain, true, rules)).toBe('tropical/semi_arid')
    expect(classifyUccMain(temperature, rain, true, { ...rules, profile: 'ucc-v0' })).toBe('tropical/arid')
    expect(classifyUccMain(temperature, rain, true, { ...rules, hamonBinFactor: 2 * rules.hamonBinFactor })).toBe('tropical/arid')
  })

  it('uses the ocean palette and respects the demand model validity gates on land', () => {
    expect(classifyUccMain(temperature, rain, false, rules)).toBe('tropical')
    expect(classifyUccMain(new Float64Array(12).fill(-4), rain, true, rules)).toBe('polar/na')
    expect(classifyUccMain(new Float64Array(12).fill(38), rain, true, rules)).toBe('tropical/na')
    expect(classifyUccMain(temperature, rain, true, { ...rules, hamonBinFactor: 0 })).toBe('tropical/na')
  })

  it('reclassifies fine terrain and preserves a separate marine regime', () => {
    const raster = uccRasterPixels({
      cells: [{ id: 37, elevation: -200, water_class: 'ocean' }, { id: 96, elevation: 500, water_class: 'land' }],
      cellIds: new Uint32Array([37, 96]), meshWidth: 2, meshHeight: 1, width: 4, height: 1,
      seaLevelM: 0, native: {
        elevation: new Float32Array([0, 0.2, 0.4, 1]), width: 4, height: 1,
        minM: -200, maxM: 4100, seaLevelM: 0,
      },
      tMonthly: new Float32Array([...new Float32Array(12).fill(25), ...temperature]),
      pMonthly: new Float32Array([...new Float32Array(12).fill(NaN), ...rain]),
      rules, lapseRateCPerM: -0.0065,
      gridClasses: {
        thermalBands: ['tropical'], supplyBands: ['semi_arid'],
        uccThermal: new Uint8Array([0, 0]), uccSupply: new Uint8Array([255, 0]),
      },
    })
    matchesColor(raster, 0, 'tropical')
    matchesColor(raster, 3, 'polar/na')
  })

  it('rejects a mismatched monthly series or unsupported declared model', () => {
    const monthly = {
      numCells: 1, months: 12, tMonthly: Float32Array.from(temperature), pMonthly: Float32Array.from(rain),
      temperatureRangeC: [21, 21], precipitationRangeMm: [25, 25],
    } satisfies MonthlyClimateData
    const yearly = {
      numCells: 1, months: 12, profile: 'ucc-v2', demandModel: 'hamon-1961', demandDaylengthH: 12,
      binDays, windowDays: 365.25, freezeThresholdC: 0, lapseRateCPerKm: 6.5,
      thermalBands: ['tropical'], supplyBands: ['semi_arid'],
      uccThermal: new Uint8Array([0]), uccSupply: new Uint8Array([0]),
      tMinC: new Float32Array([21]), tMaxC: new Float32Array([21]), pTotalMm: new Float32Array([300]),
    } as YearlyClimateData
    expect(uccDownscaleSettings(monthly, yearly)?.rules).toEqual(rules)
    expect(uccDownscaleSettings(monthly, { ...yearly, pTotalMm: new Float32Array([250]) })).toBeNull()
    expect(uccDownscaleSettings({ ...monthly, binDays: 40 }, yearly)).toBeNull()
    expect(uccDownscaleSettings(monthly, { ...yearly, demandModel: 'unknown' })).toBeNull()
  })
})
