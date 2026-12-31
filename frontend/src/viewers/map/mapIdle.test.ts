import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canWarmKoppen, onIdleMap } from './mapIdle'

describe('background climate work', () => {
  const page = Object.assign(new EventTarget(), { hidden: false })
  beforeEach(() => {
    vi.useFakeTimers()
    page.hidden = false
    vi.stubGlobal('document', page)
    vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }))
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('skips small screens, low memory and limited CPU budgets', () => {
    const device = { hardwareConcurrency: 8, deviceMemory: 8 }
    expect(canWarmKoppen(true, device)).toBe(true)
    expect(canWarmKoppen(false, device)).toBe(false)
    expect(canWarmKoppen(true, { ...device, deviceMemory: 4 })).toBe(false)
    expect(canWarmKoppen(true, { ...device, hardwareConcurrency: 2 })).toBe(false)
  })

  it('waits for quiet both before indexing and before posting climate data', async () => {
    const prepare = vi.fn(() => new Promise<number>(resolve => setTimeout(() => resolve(7), 500)))
    const start = vi.fn()
    onIdleMap(prepare, start)
    await vi.advanceTimersByTimeAsync(2500)
    window.dispatchEvent(new Event('wheel'))
    await vi.advanceTimersByTimeAsync(2800)
    expect(prepare).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400)
    window.dispatchEvent(new Event('pointermove'))
    await vi.advanceTimersByTimeAsync(2600)
    expect(start).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(500)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(start).toHaveBeenCalledWith(7)
  })

  it('cancels an idle slot if the tab goes into the background', async () => {
    const prepare = vi.fn(() => Promise.resolve(7))
    const cancel = vi.fn()
    Object.assign(window, { requestIdleCallback: () => 5, cancelIdleCallback: cancel })
    const stop = onIdleMap(prepare, vi.fn())
    await vi.advanceTimersByTimeAsync(3100)
    page.hidden = true
    document.dispatchEvent(new Event('visibilitychange'))
    expect(cancel).toHaveBeenCalledWith(5)
    expect(prepare).not.toHaveBeenCalled()
    stop()
  })

  it('never starts a stale job after an input change or foreground takeover', async () => {
    const start = vi.fn()
    page.hidden = true
    const prepare = vi.fn(() => new Promise<number>(resolve => setTimeout(() => resolve(1), 500)))
    const stop = onIdleMap(prepare, start)
    await vi.advanceTimersByTimeAsync(5000)
    expect(prepare).not.toHaveBeenCalled()
    page.hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(3100)
    expect(prepare).toHaveBeenCalledOnce()
    stop()
    await vi.advanceTimersByTimeAsync(5000)
    expect(start).not.toHaveBeenCalled()
  })
})
