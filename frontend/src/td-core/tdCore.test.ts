import { describe, expect, it } from 'vitest'
import recipeJson from './tdRecipe.json'
import { recipe } from './tdRecipe.ts'
import { planSelection, repositoryStages } from './tdSelection.ts'
import { aeqForward, aeqInverse, boundaryWeights, tangentGridPoint } from './tdGeometry.ts'
import { conditionSide, makeStagePlan, validateWindow, windowPlan } from './tdWindow.ts'
import { lapseRate, precipitationCv, seaLevelTemperature } from './tdConditioning.ts'

describe('td recipe single source', () => {
  it('TS mirror deep-equals the canonical JSON', () => {
    expect(recipe).toEqual(recipeJson)
  })
})

describe('fixed selection budget', () => {
  const window = { lat: -19.72, lon: -139.52, radiusKm: 6816.97, spanXKm: 55, spanYKm: 58 }
  const request = { window, tier: '30m', runtime: { kind: 'browser' } } as const

  it('distinguishes unknown, cold, partial and complete coverage', () => {
    expect(planSelection(request).jobs).toBeNull()
    const cold = planSelection({ ...request, saved: [] })
    expect(cold.tiles).toHaveLength(9)
    expect(cold.jobs).toEqual(cold.tiles)
    const partial = planSelection({ ...request, saved: cold.tiles!.slice(0, 4) })
    expect(partial.jobs).toEqual(cold.tiles!.slice(4))
    expect(partial.stages).toEqual(repositoryStages(cold.tiles!.slice(4)))
    expect(planSelection({ ...request, saved: cold.tiles! }).stages).toEqual({ coarse: 0, base: 0, decoder: 0 })
  })

  it('checks both axes against the actual tier and runtime before listing jobs', () => {
    const limited = { ...request, maxAxisPixels: 1800, saved: [] }
    expect(planSelection(limited)).toMatchObject({ reason: 'above_pixel_limit', jobs: null })
    expect(planSelection({ ...limited, tier: '90m' }).reason).toBeNull()
    expect(planSelection({ ...request, runtime: { kind: 'server', maxSpanKm: 57 } }).reason).toBe('above_max_span')
    expect(planSelection({ ...request, window: { ...window, spanXKm: 44 } }).reason).toBe('below_min_span')
  })
})

describe('td geometry', () => {
  it('aeq inverse/forward round-trip', () => {
    const center = { lat: -44.02, lon: 171.19, radiusKm: 6371 }
    for (const [x, y] of [[0, 0], [50, 30], [-80, 60], [120, -90]]) {
      const ll = aeqInverse(center.lat, center.lon, center.radiusKm, x, y)
      const back = aeqForward(ll, center.lat, center.lon, center.radiusKm)
      expect(back.x).toBeCloseTo(x, 6)
      expect(back.y).toBeCloseTo(y, 6)
    }
  })

  it('tangent grid point matches aeq inverse at the pixel offset', () => {
    const p = tangentGridPoint(0, 10, 6371, 150, 150, 64, 64, 63, 0)
    const ex = (63 - 31.5) * (150 / 64)
    const ny = (31.5 - 0) * (150 / 64)
    const ll = aeqInverse(0, 10, 6371, ex, ny)
    expect(p.lat).toBeCloseTo(ll.lat, 9)
    expect(p.lon).toBeCloseTo(ll.lon, 9)
  })

  it('boundary weights are L2-normalised and smooth across the band', () => {
    const w = boundaryWeights(25, 6371)
    const norm = Math.sqrt(Object.values(w).reduce((s, v) => s + v * v, 0))
    expect(norm).toBeCloseTo(1, 6)
    expect(w.eq).toBeGreaterThan(0)
    expect(w.mid_n).toBeGreaterThan(0)
  })
})

describe('td window planning', () => {
  it('conditionSide uses half-to-even rounding floored at 2', () => {
    expect(conditionSide(45, 23)).toBe(2)
    expect(conditionSide(120, 23)).toBe(5)
    expect(conditionSide(184, 23)).toBe(8)
    expect(conditionSide(200, 23)).toBe(9)
    // 2.5 cells -> half-to-even rounds to 2
    expect(conditionSide(57.5, 23)).toBe(2)
    // 3.5 cells -> half-to-even rounds to 4
    expect(conditionSide(80.5, 23)).toBe(4)
  })

  it('rectangular window keeps isotropic pitch and snaps the y extent', () => {
    const w = { lat: -44.02, lon: 171.19, spanXKm: 200, spanYKm: 120, radiusKm: 6371 }
    const plan = windowPlan(w, 23)
    expect(plan.nX).not.toBe(plan.nY)
    const pitch = plan.pitchKm
    expect(Math.abs(w.spanYKm - plan.nY * pitch)).toBeLessThanOrEqual(pitch / 2 + 1e-6)
    expect(() => validateWindow(w, plan.nX, plan.nY)).not.toThrow()
  })

  it('validateWindow rejects genuinely anisotropic pixel counts', () => {
    const w = { lat: 0, lon: 0, spanXKm: 100, spanYKm: 100, radiusKm: 6371 }
    expect(() => validateWindow(w, 50, 20)).toThrow(/isotropic/)
  })

  it('rectangular stage plan tiles stay square, mosaic is M×N', () => {
    const stage = makeStagePlan(64 * 256, 64 * 256, 8, 5)
    expect(stage.sizeX).toBe(8 * 256)
    expect(stage.sizeY).toBe(5 * 256)
    expect(stage.sizeX).not.toBe(stage.sizeY)
    expect(stage.totals.decoder).toBeGreaterThan(0)
    expect(stage.padded.right - stage.padded.left).toBe(stage.sizeX + 96)
    expect(stage.padded.bottom - stage.padded.top).toBe(stage.sizeY + 96)
  })
})

describe('td conditioning recipe', () => {
  it('lapse rate clips to [-9.8, -4] per km', () => {
    expect(lapseRate(0)).toBeCloseTo(-6.5 / 1000, 12)
    expect(lapseRate(3000)).toBeCloseTo(-4.0 / 1000, 12)
    expect(lapseRate(-5000)).toBeCloseTo(-9.8 / 1000, 12)
  })

  it('sea-level temperature subtracts lapse times reference elevation', () => {
    const t = seaLevelTemperature(15, 800, 1000)
    expect(t).toBeCloseTo(15 - lapseRate(800) * 1000, 9)
    expect(seaLevelTemperature(15, 800, -50)).toBeCloseTo(15, 9)
  })

  it('precipitation CV guards a near-zero mean with the recipe epsilon', () => {
    expect(precipitationCv(0, 0)).toBe(0)
    expect(precipitationCv(100, 10)).toBeCloseTo(10, 9)
  })
})
