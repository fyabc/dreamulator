import { describe, expect, it } from 'vitest'
import { inspectorLayout, readInspectorPreference } from './inspectorLayout'

describe('global map inspector', () => {
  it('keeps the map at full width before and during a selection', () => {
    expect(inspectorLayout('auto', false, false)).toBe('hidden')
    expect(inspectorLayout('auto', true, false)).toBe('floating')
  })

  it('keeps timeline and trial controls docked even without a selection', () => {
    expect(inspectorLayout('auto', false, true)).toBe('docked')
    expect(inspectorLayout('auto', true, true)).toBe('docked')
  })

  it('honours explicit pin and collapse across all view states', () => {
    for (const selected of [false, true]) {
      for (const readings of [false, true]) {
        expect(inspectorLayout('pinned', selected, readings)).toBe('docked')
        expect(inspectorLayout('collapsed', selected, readings)).toBe('hidden')
      }
    }
  })

  it('keeps saved collapse and pin preferences and treats the old default as automatic', () => {
    expect(readInspectorPreference('1')).toBe('collapsed')
    expect(readInspectorPreference('pinned')).toBe('pinned')
    for (const value of [null, '0', 'auto', 'unknown']) expect(readInspectorPreference(value)).toBe('auto')
  })
})
