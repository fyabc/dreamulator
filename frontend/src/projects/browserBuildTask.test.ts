import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkpointRecord } from './buildCheckpointStore'
import { readBuildCheckpoint, type Checkpoint } from './buildCheckpoint'
import { busy, startBrowserBuild, useBrowserBuild } from './browserBuildTask'

const records = vi.hoisted(() => new Map<string, Checkpoint>())
vi.mock('./buildCheckpointStore', () => ({
  checkpointRecord: vi.fn(async (id: string, update?: (prior?: Checkpoint) => Checkpoint | undefined) => {
    const prior = records.get(id)
    if (update) {
      const next = update(prior)
      if (next) records.set(id, next)
      else records.delete(id)
    }
    return prior
  }),
}))

const current = () => useBrowserBuild.getState().task
const unload = () => {
  const event = new Event('beforeunload', { cancelable: true })
  Object.defineProperty(event, 'returnValue', { value: false, writable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeEach(() => {
  records.clear()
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
  expect(await readBuildCheckpoint('world')).toBeUndefined()
})

it('allows cancelling downstream computation after a climate checkpoint was saved', async () => {
  const run = startBrowserBuild('world', 'Coast', async (signal, notify) => {
    notify('saving')
    expect(current()?.cancel).toBeUndefined()
    notify({ layer: 'ecology', engine: 'ecology', state: 'running', bootstrap: false, errors: [],
      planned_steps: null, step: null })
    current()?.cancel?.()
    signal.throwIfAborted()
    return { savedAt: 'now' }
  }, 0, undefined, 'copy')
  expect(await run).toBe(false)
  expect(current()).toBeNull()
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
    expect(await readBuildCheckpoint('world')).toBeUndefined()
  },
)

it('persists the active layer even when the plan already lists later stages', async () => {
  await startBrowserBuild('world', 'Coast', async (_, notify) => {
    const event = { bootstrap: false, errors: [], planned_steps: null, step: null }
    notify({ ...event, layer: 'astronomy', engine: 'orbit', state: 'succeeded' })
    notify({ ...event, layer: 'geological', engine: 'terrain', state: 'running' })
    notify({ ...event, layer: 'civilization', engine: 'cities', state: 'pending' })
    vi.advanceTimersByTime(7400)
    expect(await readBuildCheckpoint('world', 123)).toMatchObject({
      phase: 'running', completed: 'astronomy', layer: 'geological', seconds: 5, cells: 50000,
    })
    expect(await readBuildCheckpoint('world', 124)).toBeUndefined()
    expect(await readBuildCheckpoint('second')).toBeUndefined()
    window.dispatchEvent(new Event('pagehide'))
    expect((await readBuildCheckpoint('world'))?.seconds).toBe(7)
    notify('saving')
    expect((await readBuildCheckpoint('world'))?.phase).toBe('saving')
    return { savedAt: 'now' }
  }, 123, 50000)
  expect(await readBuildCheckpoint('world')).toBeUndefined()
})

it('leaves a newer job from a second tab intact', async () => {
  await startBrowserBuild('world', 'Coast', async () => {
    records.set('world', { ...records.get('world')!, jobId: 'other' })
    vi.advanceTimersByTime(6000)
    return { savedAt: 'now' }
  })
  expect((await readBuildCheckpoint('world'))?.jobId).toBe('other')
  records.set('world', { ...records.get('world')!, seconds: -1 })
  expect(await readBuildCheckpoint('world')).toBeUndefined()
})

it('allows building when progress storage is blocked', async () => {
  vi.mocked(checkpointRecord).mockRejectedValueOnce(new Error('denied'))
  expect(await startBrowserBuild('world', 'Coast', async () => ({ savedAt: 'now' }))).toBe(true)
  expect(await readBuildCheckpoint('world')).toBeUndefined()
})

it('does not publish progress or leave a checkpoint for a cancelled unsaved copy', async () => {
  const result = await startBrowserBuild('pending-copy', 'Copy', async signal => {
    expect(current()?.acknowledged).toBe(true)
    expect(busy(current())).toBe(true)
    current()?.cancel?.()
    signal.throwIfAborted()
    return { savedAt: 'never' }
  }, 0, undefined, 'copy')
  expect(result).toBe(false)
  expect(current()).toBeNull()
  expect(records.size).toBe(0)
  expect(unload()).toBe(false)
})
