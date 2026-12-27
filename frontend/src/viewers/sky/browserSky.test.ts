import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserSkyReply } from './browserSky.worker'
import type { SkyEphemerisResult, SkyProgress } from './types'

const request = { runtime: 'runtime', solver: 'solver', catalog: 'demo', query: { lat: 36 } }
const sky: SkyEphemerisResult = {
  observer_id: 'moon', lat_deg: 36, lon_deg: 0, at_days: 0,
  solar_day_days: null, spin_source: null, targets: [],
}

class SkyWorker {
  onmessage?: (message: { data: BrowserSkyReply | SkyProgress }) => void
  postMessage = vi.fn()
  send(data: BrowserSkyReply | SkyProgress) {
    this.onmessage?.({ data })
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

describe('browser sky queue', () => {
  it('keeps the worker assigned to the current request until the final result', async () => {
    const worker = new SkyWorker()
    vi.stubGlobal('Worker', class { constructor() { return worker } })
    const { runBrowserSky } = await import('./browserSky')
    const progress = vi.fn()
    const first = runBrowserSky(request, undefined, progress)
    const second = runBrowserSky(request)
    await Promise.resolve()
    worker.send({ phase: 'runtime' })
    worker.send({ phase: 'events', preview: sky })
    await Promise.resolve()
    expect(progress).toHaveBeenCalledTimes(2)
    expect(worker.postMessage).toHaveBeenCalledTimes(1)
    worker.send({ result: sky })
    expect(await first).toBe(sky)
    await Promise.resolve()
    expect(worker.postMessage).toHaveBeenCalledTimes(2)
    worker.send({ error: 'unavailable' })
    await expect(second).rejects.toThrow('unavailable')
  })

  it('drops intermediate and final results after the observation changed', async () => {
    const worker = new SkyWorker()
    vi.stubGlobal('Worker', class { constructor() { return worker } })
    const { runBrowserSky } = await import('./browserSky')
    const controller = new AbortController()
    const progress = vi.fn()
    const result = runBrowserSky(request, controller.signal, progress)
    await Promise.resolve()
    controller.abort()
    worker.send({ phase: 'events', preview: sky })
    worker.send({ result: sky })
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(progress).not.toHaveBeenCalled()
  })
})
