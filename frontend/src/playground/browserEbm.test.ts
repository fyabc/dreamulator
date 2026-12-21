import { afterEach, describe, expect, it, vi } from 'vitest'
import { startBrowserEbm } from './browserEbm'

const sent: Record<string, unknown>[] = []

class FakeWorker {
  onmessage = null
  onerror = null
  onmessageerror = null
  postMessage(message: Record<string, unknown>) { sent.push(message) }
  terminate() {}
}

afterEach(() => {
  sent.length = 0
  vi.unstubAllGlobals()
})

describe('browser EBM mesh requests', () => {
  it('passes a built geological mesh without a browser mesh-building stage', () => {
    vi.stubGlobal('Worker', FakeWorker)
    const mesh = new Blob(['built mesh'])
    const controller = new AbortController()
    const job = startBrowserEbm({
      runtime: 'runtime.zip', solver: 'solver.zip', mesh: { file: mesh }, cells: 16,
      forcing: { axial_tilt_deg: 24, rotation_period_days: 1 },
      config: { seed: 7, orbital_period_days: 410 },
    }, controller.signal, { world: 'template', planet: 'planet_gaia', branch: null })
    expect(job.builds_mesh).toBeUndefined()
    expect(sent).toHaveLength(1)
    expect(sent[0].mesh).toEqual({ file: mesh })
    controller.abort()
  })

  it('keeps the heightmap mesh-building stage for raw heightmap trials', () => {
    vi.stubGlobal('Worker', FakeWorker)
    const controller = new AbortController()
    const job = startBrowserEbm({
      runtime: 'runtime.zip', solver: 'solver.zip',
      mesh: { image: new Blob(['png']), name: 'height.png', sha256: 'a'.repeat(64),
        mapping: { mode: 'range', min_m: -100, max_m: 100, sea_level_m: 0 } },
      cells: 16, forcing: { axial_tilt_deg: 24, rotation_period_days: 1 },
      config: { seed: 7, orbital_period_days: 410 },
    }, controller.signal, { world: 'heightmap', planet: 'planet_terra', branch: null })
    expect(job.builds_mesh).toBe(true)
    controller.abort()
  })
})
