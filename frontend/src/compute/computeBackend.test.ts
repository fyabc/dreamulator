import { describe, expect, it } from 'vitest'
import { resolveBackend, type ComputeBackend } from './computeBackend'

type Id = 'local' | 'webgpu'
const ready = (id: Id, rank: number, device: string | null = id): ComputeBackend<Id> => ({ id, rank, status: { state: 'ready', device } })
const pending = (id: Id, rank = 0): ComputeBackend<Id> => ({ id, rank, status: { state: 'pending' } })
const unavailable = (id: Id, reason = 'x'): ComputeBackend<Id> => ({ id, rank: 0, status: { state: 'unavailable', reason } })

describe('compute backend choice', () => {
  it('follows the ranks when the choice is automatic', () => {
    const local = ready('local', 2, null)
    const webgpu = ready('webgpu', 1, 'AMD gcn-5')
    expect(resolveBackend([local, webgpu], 'auto')).toBe(webgpu)
    expect(resolveBackend([local, ready('webgpu', 2, 'AMD gcn-5')], 'auto')).toBe(local)
  })

  it('waits for every probe before choosing automatically', () => {
    expect(resolveBackend([ready('webgpu', 1), pending('local', 0)], 'auto')).toBeNull()
    expect(resolveBackend([ready('webgpu', 1), unavailable('local')], 'auto')?.id).toBe('webgpu')
  })

  it('runs the backend the user picked', () => {
    const local = ready('local', 0, 'RTX 3060')
    expect(resolveBackend([local, ready('webgpu', 1)], 'webgpu')?.id).toBe('webgpu')
    expect(resolveBackend([local, ready('webgpu', 1)], 'local')).toBe(local)
  })

  it('waits while the picked backend is still being probed', () => {
    expect(resolveBackend([pending('local'), ready('webgpu', 1)], 'local')).toBeNull()
  })

  it('falls back to the automatic order when the pick cannot run', () => {
    const local = ready('local', 0, 'RTX 3060')
    expect(resolveBackend([local, unavailable('webgpu')], 'webgpu')).toBe(local)
    expect(resolveBackend([local, pending('webgpu')], 'webgpu')).toBeNull()
    expect(resolveBackend([unavailable('local'), ready('webgpu', 1)], 'local')?.id).toBe('webgpu')
  })

  it('ignores a stored pick that is not offered here', () => {
    const webgpu = ready('webgpu', 1)
    expect(resolveBackend([webgpu], 'local' as Id)).toBe(webgpu)
  })

  it('has nothing to run when no backend is ready', () => {
    expect(resolveBackend([unavailable('local'), unavailable('webgpu')], 'auto')).toBeNull()
    expect(resolveBackend([], 'auto')).toBeNull()
  })
})
