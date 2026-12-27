import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { busy, interruptedBuild, startBrowserBuild, useBrowserBuild } from './browserBuildTask'

const current = () => useBrowserBuild.getState().task
const unload = () => {
  const event = new Event('beforeunload', { cancelable: true })
  Object.defineProperty(event, 'returnValue', { value: false, writable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  vi.useFakeTimers()
  const storage = new Map<string, string>()
  vi.stubGlobal('sessionStorage', {
    getItem: storage.get.bind(storage), setItem: storage.set.bind(storage), removeItem: storage.delete.bind(storage),
  })
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setInterval, clearInterval }))
})

afterEach(() => {
  useBrowserBuild.setState({ task: null })
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('keeps the build alive without observers, advances the clock and protects saving', async () => {
  const detach = useBrowserBuild.subscribe(vi.fn())
  const run = startBrowserBuild('world', 'Coast', async (signal, notify) => {
    detach()
    expect(unload()).toBe(true)
    expect(busy(current())).toBe(true)
    expect(signal.aborted).toBe(false)
    vi.advanceTimersByTime(3000)
    expect(current()?.job.elapsed_seconds).toBeCloseTo(3)
    notify({ layer: 'geological', engine: 'terrain', state: 'running', bootstrap: false, errors: [],
      planned_steps: null, step: null })
    expect(current()?.job.stages[0].layer).toBe('geological')
    notify('saving')
    expect(current()?.cancel).toBeUndefined()
    expect(unload()).toBe(true)
    return { savedAt: 'now' }
  })
  const duplicate = vi.fn()
  expect(await startBrowserBuild('other', 'B', duplicate)).toBe(false)
  expect(duplicate).not.toHaveBeenCalled()
  expect(await run).toBe(true)
  expect(current()?.phase).toBe('done')
  expect(unload()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  expect(interruptedBuild('world')).toBe(false)
})

it('only cancels on request and allows a retry after cancellation', async () => {
  const run = startBrowserBuild('world', 'A', signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  }))
  current()?.cancel?.()
  expect(await run).toBe(false)
  expect(current()?.phase).toBe('cancelled')
  expect(unload()).toBe(false)
  expect(await startBrowserBuild('world', 'A', async () => ({ savedAt: 'now' }))).toBe(true)
})

it.each([['QuotaExceededError', 'saveFailed'], ['WorldChangedError', 'changed']])(
  'clears the guard after %s without reporting success', async (name, phase) => {
    const result = await startBrowserBuild('world', 'A', async (_, notify) => {
      notify('saving')
      throw new DOMException('Unable to commit', name)
    })
    expect(result).toBe(false)
    expect(current()?.phase).toBe(phase)
    expect(unload()).toBe(false)
    expect(interruptedBuild('world')).toBe(false)
  },
)

it('reports an interrupted build only for the matching world', () => {
  sessionStorage.setItem('dreamulator-running-build', 'one')
  expect(interruptedBuild('two')).toBe(false)
  expect(interruptedBuild('one')).toBe(true)
})
