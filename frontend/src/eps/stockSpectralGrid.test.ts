import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => vi.resetModules())

describe('EPS Worker grid selection', () => {
  it('uses T21 when the probe loads without a selection', async () => {
    const { createT21SpectralTransform, T21_MODE_COUNT } = await import('./spectralTransform')
    const { selectStockSpectralGrid } = await import('./stockSpectralGrid')
    const { grid } = createT21SpectralTransform(6_371_000)
    expect([grid.longitudesRad.length, grid.latitudesRad.length, T21_MODE_COUNT]).toEqual([64, 32, 253])
    expect(() => selectStockSpectralGrid(42)).toThrow('already initialized')
  })

  it('allocates the T42 grid and recovers a harmonic above the T21 cutoff', async () => {
    const { selectStockSpectralGrid } = await import('./stockSpectralGrid')
    selectStockSpectralGrid(42)
    expect(() => selectStockSpectralGrid(21)).toThrow('already initialized')
    const { createT21SpectralTransform, T21_MODE_COUNT, t21ModeIndex } = await import('./spectralTransform')
    const { grid, analyze, synthesize } = createT21SpectralTransform(6_371_000)
    expect([grid.longitudesRad.length, grid.latitudesRad.length, T21_MODE_COUNT]).toEqual([128, 64, 946])
    const real = new Float64Array(T21_MODE_COUNT)
    const imaginary = new Float64Array(T21_MODE_COUNT)
    const mode = t21ModeIndex(42, 12)
    real[mode] = 1
    imaginary[mode] = -0.25
    const roundTrip = analyze(synthesize({ real, imaginary }))
    expect(roundTrip.real[mode]).toBeCloseTo(1, 10)
    expect(roundTrip.imaginary[mode]).toBeCloseTo(-0.25, 10)
    roundTrip.real[mode] -= 1
    roundTrip.imaginary[mode] += 0.25
    expect(Math.max(...roundTrip.real.map(Math.abs), ...roundTrip.imaginary.map(Math.abs))).toBeLessThan(1e-10)
  })
})
