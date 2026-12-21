import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../i18n', () => ({ default: { language: 'en' } }))

import { api } from './client'
import {
  buildJobKey,
  buildJobStorageKey,
  buildPlanKey,
  isBuildActive,
  resolveBuildJobState,
  stageExecutionState,
  type BuildJob,
} from './buildJobs'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('build job client', () => {
  it('reads the build grid for the selected branch without starting a job', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const grid = { num_cells: 3072, reuses_mesh: false }
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => grid })
    vi.stubGlobal('fetch', fetch)
    await expect(api.getBuildGrid('my world', 'test branch')).resolves.toEqual(grid)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('/api/worlds/my%20world/build-grid?branch=test%20branch')
    expect(init.method).toBeUndefined()
    expect(init.cache).toBe('no-store')
  })

  it('passes branch, engine and force through the background API', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'job' }) })
    vi.stubGlobal('fetch', fetch)
    await api.startBuildJob('my world', { branch: 'climate-dev', engine: 'climate', force: true })
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('/api/worlds/my%20world/build-jobs')
    expect(JSON.parse(init.body)).toEqual({ branch: 'climate-dev', engine: 'climate', force: true })
    await api.getBuildJob('my world', 'job')
    expect(fetch.mock.calls[1][0]).toBe('/api/worlds/my%20world/build-jobs/job')
  })

  it('passes a start layer through the background API', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'job' }) })
    vi.stubGlobal('fetch', fetch)
    await api.startBuildJob('my world', { branch: 'climate-dev', start_layer: 'climate' })
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      branch: 'climate-dev', start_layer: 'climate',
    })
  })

  it('reads the branch build plan without starting a job', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const plan = { start_layer: 'climate', recompute: ['climate'] }
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => plan })
    vi.stubGlobal('fetch', fetch)
    await expect(api.getBuildPlan('my world', 'test branch')).resolves.toEqual(plan)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('/api/worlds/my%20world/build-plan?branch=test%20branch')
    expect(init.cache).toBe('no-store')
  })

  it('preserves the synchronous client while adding branch and force', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'false')
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'success' }) })
    vi.stubGlobal('fetch', fetch)
    await api.buildWorld('sample', 'climate', { branch: 'test', force: true })
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      branch: 'test', force: true, engine: 'climate',
    })
  })

  it('rejects build operations in static mode before any network request', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'true')
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    await expect(api.getBuildGrid('sample')).rejects.toThrow('not available in static mode')
    await expect(api.startBuildJob('sample')).rejects.toThrow('not available in static mode')
    await expect(api.getBuildJob('sample', 'job')).rejects.toThrow('not available in static mode')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads the exported build plan in static mode', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'true')
    const plan = { branch: 'climate-dev', fork_layer: null, read_only: false,
      layers: [{ name: 'climate', derived_fresh: 'fresh', input_source: null, last_build_time: null }],
      start_layer: null, recompute: [] }
    const fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => plan,
    })
    vi.stubGlobal('fetch', fetch)
    await expect(api.getBuildPlan('sample', 'climate-dev')).resolves.toEqual(plan)
    expect(String(fetch.mock.calls[0][0]))
      .toBe('/data/worlds/sample/branches/climate-dev/build-plan.json')
  })

  it('returns null for the static build plan when the export lacks it', async () => {
    vi.stubEnv('VITE_STATIC_MODE', 'true')
    const fetch = vi.fn().mockResolvedValue({ ok: false, status: 404 })
    vi.stubGlobal('fetch', fetch)
    await expect(api.getBuildPlan('sample')).resolves.toBeNull()
    const urls = fetch.mock.calls.map(([url]) => String(url))
    // The branch probe 404s and falls back to the root before giving up.
    expect(urls).toEqual(['/data/worlds/sample/build-plan.json'])
  })
})

describe('build job state helpers', () => {
  const job = (state: BuildJob['state']): BuildJob => ({
    id: 'job', world: 'w', branch: null, engine: null, start_layer: null, force: false, state,
    created_at: '', started_at: null, updated_at: '', finished_at: null, elapsed_seconds: 0,
    current_engine: null, stages: [], result: null, error: null,
  })

  it('folds validating into running and skipped into succeeded, keeping the rest', () => {
    expect(stageExecutionState('validating')).toBe('running')
    expect(stageExecutionState('skipped')).toBe('succeeded')
    for (const state of ['pending', 'running', 'succeeded', 'failed', 'not_run'] as const) {
      expect(stageExecutionState(state)).toBe(state)
    }
  })

  it('treats queued and running as active', () => {
    expect(isBuildActive(job('queued'))).toBe(true)
    expect(isBuildActive(job('running'))).toBe(true)
    expect(isBuildActive(job('succeeded'))).toBe(false)
    expect(isBuildActive(null)).toBe(false)
  })

  it('shares the localStorage key format between the map bar and the world page', () => {
    expect(buildJobStorageKey('w', 'b')).toBe('dreamulator-build:["w","b"]')
    expect(buildJobStorageKey('w', null)).toBe('dreamulator-build:["w",null]')
    expect(buildJobKey('w', 'job')).toEqual(['buildJob', 'w', 'job'])
    expect(buildPlanKey('w', 'b')).toEqual(['buildPlan', 'w', 'b'])
  })

  it('resolves the tracker flags from the status query', () => {
    expect(resolveBuildJobState({ id: null, data: undefined, error: null }))
      .toEqual({ hasId: false, active: false, lost: false, terminal: false })
    expect(resolveBuildJobState({ id: 'job', data: job('running'), error: null }))
      .toEqual({ hasId: true, active: true, lost: false, terminal: false })
    expect(resolveBuildJobState({ id: 'job', data: job('succeeded'), error: null }))
      .toEqual({ hasId: true, active: false, lost: false, terminal: true })
    // A stored id that no longer resolves is a lost job, not a finished one.
    expect(resolveBuildJobState({ id: 'job', data: null, error: null }))
      .toEqual({ hasId: true, active: false, lost: true, terminal: false })
    // A failing status query must not look like a settled build.
    expect(resolveBuildJobState({ id: 'job', data: job('failed'), error: new Error('network') }))
      .toEqual({ hasId: true, active: false, lost: false, terminal: false })
  })
})
