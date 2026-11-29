import { describe, expect, it } from 'vitest'
import type { BuildPlan, LayerBuildState } from '../../api/buildJobs'
import {
  allLayersAbsent,
  buildKind,
  buildSummaryKind,
  resultSegment,
  staleOnMtimeBasis,
} from './mapTopStatusBarState'

const layer = (name: string, derived_fresh: string, basis?: 'projection' | 'mtime'): LayerBuildState => ({
  name, derived_fresh, input_source: 'root', last_build_time: null, freshness_basis: basis,
})

const plan = (layers: LayerBuildState[], start_layer: string | null = null, read_only = false): BuildPlan => ({
  branch: null, fork_layer: null, read_only, layers, start_layer,
  recompute: start_layer ? layers.slice(layers.findIndex(item => item.name === start_layer)).map(item => item.name) : [],
})

const ASTRONOMY = layer('astronomy', 'stale', 'mtime')
const GEOLOGY = layer('geological', 'fresh')

describe('build summary', () => {
  it('calls a world whose every layer lacks derived data unbuilt', () => {
    const unbuilt = plan([layer('astronomy', 'absent'), layer('geological', 'absent')], 'astronomy')
    expect(allLayersAbsent(unbuilt)).toBe(true)
    expect(buildSummaryKind(unbuilt, false)).toBe('unbuilt')
    // An empty plan carries no verdict at all.
    expect(allLayersAbsent(plan([]))).toBe(false)
  })

  it('prefers the running build over any plan state', () => {
    expect(buildSummaryKind(plan([ASTRONOMY], 'astronomy'), true)).toBe('building')
  })

  it('reports fresh, pending and unbuilt in that order', () => {
    expect(buildSummaryKind(plan([GEOLOGY]), false)).toBe('fresh')
    expect(buildSummaryKind(plan([ASTRONOMY, GEOLOGY], 'astronomy'), false)).toBe('pending')
    // Partly built worlds are pending, not unbuilt.
    const partial = plan([GEOLOGY, layer('climate', 'absent')], 'climate')
    expect(buildSummaryKind(partial, false)).toBe('pending')
  })
})

describe('mtime basis note', () => {
  it('shows only when a layer is stale by file time', () => {
    expect(staleOnMtimeBasis(plan([ASTRONOMY, GEOLOGY], 'astronomy'))).toBe(true)
    expect(staleOnMtimeBasis(plan([layer('astronomy', 'stale', 'projection'), GEOLOGY], 'astronomy'))).toBe(false)
    // Fresh and upstream-changed layers judged by mtime do not count.
    expect(staleOnMtimeBasis(plan([layer('astronomy', 'fresh', 'mtime'), GEOLOGY]))).toBe(false)
    expect(staleOnMtimeBasis(plan([layer('astronomy', 'stale', 'projection'), layer('climate', 'fresh', 'mtime')], 'astronomy'))).toBe(false)
    // Older exports without the field stay silent.
    expect(staleOnMtimeBasis(plan([layer('astronomy', 'stale'), GEOLOGY], 'astronomy'))).toBe(false)
  })
})

describe('build kind', () => {
  it('puts a browser world first: it has no engine plan at all', () => {
    expect(buildKind({ staticMode: true, browserWorld: true, plan: undefined })).toBe('browser')
  })

  it('has nothing to show without plan data', () => {
    expect(buildKind({ staticMode: true, browserWorld: false, plan: null })).toBe('unavailable')
    expect(buildKind({ staticMode: false, browserWorld: false, plan: undefined })).toBe('unavailable')
  })

  it('keeps reference roots read-only in both modes and splits the rest by deployment', () => {
    const reference = plan([GEOLOGY], null, true)
    expect(buildKind({ staticMode: false, browserWorld: false, plan: reference })).toBe('reference')
    expect(buildKind({ staticMode: true, browserWorld: false, plan: reference })).toBe('reference')
    expect(buildKind({ staticMode: false, browserWorld: false, plan: plan([GEOLOGY]) })).toBe('server')
    expect(buildKind({ staticMode: true, browserWorld: false, plan: plan([GEOLOGY]) })).toBe('static-published')
  })
})

describe('result segment', () => {
  const base = { staticMode: false, browserWorld: false, trialManifest: false, hasResult: false, mode: 'official' as const, awaitingBuild: false }

  it('is a switch wherever a development result exists', () => {
    expect(resultSegment({ ...base, hasResult: true })).toEqual({ control: true, label: 'officialResult', caption: 'sourceBuild' })
  })

  it('is a switch on the static site where a browser trial can produce a result', () => {
    expect(resultSegment({ ...base, staticMode: true, trialManifest: true }))
      .toEqual({ control: true, label: 'officialResult', caption: 'sourceBuild' })
    // Without a manifest there is no development source: a plain label.
    expect(resultSegment({ ...base, staticMode: true, trialManifest: false }).control).toBe(false)
  })

  it('names the source of the current view', () => {
    expect(resultSegment({ ...base, hasResult: true, mode: 'trial' }).caption).toBe('sourceTrial')
    expect(resultSegment({ ...base, staticMode: true, trialManifest: true, mode: 'trial' }).caption).toBe('developmentMissing')
    expect(resultSegment({ ...base, awaitingBuild: true }).caption).toBe('sourceRaster')
  })

  it('gives a browser world a single label instead of a formal/development switch', () => {
    expect(resultSegment({ ...base, staticMode: true, browserWorld: true, hasResult: true, mode: 'trial' }))
      .toEqual({ control: false, label: 'browserBuild', caption: null })
    expect(resultSegment({ ...base, staticMode: true, browserWorld: true, hasResult: true, mode: 'official' }))
      .toEqual({ control: false, label: 'sourceRaster', caption: null })
    expect(resultSegment({ ...base, staticMode: true, browserWorld: true }).label).toBe('sourceRaster')
  })
})
