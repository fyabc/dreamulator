import { describe, expect, it } from 'vitest'
import { stockMapCheckpointTimestep, stockMapSolverVersion, type StockMapCheckpoint } from './stockMapCheckpoint'
import { encodeStockMapCheckpointFile, readStockMapCheckpointFile } from './stockMapCheckpointFile'

const checkpoint: StockMapCheckpoint = {
  format: 1, solverVersion: stockMapSolverVersion, resolution: 21, runId: 'annual-test',
  step: 384, savedYear: 1, surfaceKind: 'mesh', rotationPeriodDays: 1, obliquityDeg: 23,
  state: 'solver state', monthlySums: Float32Array.of(100, -0, 0.125, 200).subarray(1, 3), months: [],
}

describe('EPS map checkpoint files', () => {
  it('round-trips the checkpoint and preserves Float32 slice contents and signed zero', async () => {
    const restored = await readStockMapCheckpointFile(encodeStockMapCheckpointFile(checkpoint))
    expect(restored).toEqual(checkpoint)
    expect(restored.monthlySums).toBeInstanceOf(Float32Array)
    expect(Object.is(restored.monthlySums?.[0], -0)).toBe(true)
  })

  it('preserves the effective initial temperature and rejects a malformed one', async () => {
    const initialized = { ...checkpoint, initialization: { strategy: 'fast' as const, temperatureK: 291.375 } }
    expect(await readStockMapCheckpointFile(encodeStockMapCheckpointFile(initialized))).toEqual(initialized)
    await expect(readStockMapCheckpointFile(encodeStockMapCheckpointFile({
      ...initialized, initialization: { strategy: 'fast', temperatureK: 0 },
    }))).rejects.toThrow()
  })

  it('round-trips a custom start and absolute run limit, rejecting partial or invalid settings', async () => {
    const saved = { ...checkpoint, runPlan: { mode: 'balance' as const, untilYear: 28 },
      initialization: { strategy: 'custom' as const, temperatureK: 260 } }
    expect(await readStockMapCheckpointFile(encodeStockMapCheckpointFile(saved))).toEqual(saved)
    for (const invalid of [
      { runPlan: { mode: 'year' as const, untilYear: 0 } },
      { initialization: { strategy: 'custom' as const, temperatureK: 500 } },
    ]) {
      await expect(readStockMapCheckpointFile(encodeStockMapCheckpointFile({ ...saved, ...invalid }))).rejects.toThrow()
    }
  })

  it('keeps the saved timestep and interprets old checkpoints as 15-minute runs', async () => {
    const old = await readStockMapCheckpointFile(encodeStockMapCheckpointFile(checkpoint))
    const saved = await readStockMapCheckpointFile(encodeStockMapCheckpointFile({ ...checkpoint, timestepMinutes: 45 }))
    expect(stockMapCheckpointTimestep(old)).toBe(15)
    expect(stockMapCheckpointTimestep(saved)).toBe(45)
    const encoded = await encodeStockMapCheckpointFile(saved).text()
    const invalid = new Blob([encoded.replace('"timestepMinutes":45', '"timestepMinutes":60')])
    await expect(readStockMapCheckpointFile(invalid)).rejects.toThrow()
  })

  it('rejects a climate statistics file and an invalid checkpoint envelope', async () => {
    await expect(readStockMapCheckpointFile(new Blob(['{"format":"dreamulator-eps-climate-v1"}']))).rejects.toThrow()
    await expect(readStockMapCheckpointFile(encodeStockMapCheckpointFile({...checkpoint, step: 0}))).rejects.toThrow()
  })
})
