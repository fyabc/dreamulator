import { describe, expect, it } from 'vitest'
import type { BuildPlan, LayerBuildState } from '../../api/buildJobs'
import type { SavedClimateTrial } from '../../api/climateTrials'
import {
  allLayersAbsent,
  baseResultLabel,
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

  it('distinguishes missing receipts from both fresh results and real changes', () => {
    const snapshot = layer('geological', 'unverified')
    expect(buildSummaryKind(plan([snapshot]), false)).toBe('unverified')
    expect(buildSummaryKind(plan([snapshot, layer('climate', 'stale', 'projection')], 'climate'), false)).toBe('pending')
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
  it('preserves the full result label after a browser build and when inputs change', () => {
    expect(baseResultLabel('browser', plan([GEOLOGY]), false)).toBe('officialResult')
    expect(baseResultLabel('browser', plan([ASTRONOMY], 'astronomy'), false)).toBe('officialResult')
    expect(baseResultLabel('browser', plan([layer('geological', 'absent')]), false)).toBe('sourceRaster')
    expect(baseResultLabel('browser', null, true)).toBe('sourceRaster')
    expect(baseResultLabel('reference', null, false)).toBe('referenceResult')
  })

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
  const base = { current: 'base' as const, fastAvailable: false, epsAvailable: false }

  it('shows the base source when no trial can be displayed, including EPS startup', () => {
    const official = resultSegment('officialResult', { ...base, current: 'eps' })
    expect(official.options).toEqual([{ value: 'base', label: 'officialResult' }])
    expect(official.selected.value).toBe('base')
    expect(resultSegment('sourceRaster', base).selected.label).toBe('sourceRaster')
    expect(resultSegment('referenceResult', base).selected.label).toBe('referenceResult')
  })

  it('offers each available trial by its actual name', () => {
    const result = resultSegment('officialResult', { current: 'eps', fastAvailable: true, epsAvailable: true })
    expect(result.options.map(option => option.label)).toEqual(['officialResult', 'fastTrial', 'epsTrial'])
    expect(result.selected.label).toBe('epsTrial')
  })

  it('names a loaded saved climate separately from an unsaved fast trial', () => {
    expect(resultSegment('sourceRaster', { ...base, current: 'fast', fastAvailable: true })
      .selected.label).toBe('fastTrial')
    expect(resultSegment('sourceRaster', {
      ...base, current: 'fast', fastAvailable: true, saved: {} as SavedClimateTrial,
    }).selected.label).toBe('savedClimate')
  })
})
