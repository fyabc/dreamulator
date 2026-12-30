import { describe, expect, it } from 'vitest'
import { linkedOverlays, activeMainLayerId, applyLayerLink, initialLayerState, syncLinkedOverlays } from './layerStateInit'

describe('global map layer links', () => {
  it('restores a plate overlay with its configured opacity over the terrain base', () => {
    const original = initialLayerState('plates', false)
    const params = new URLSearchParams('layer=terrain')
    syncLinkedOverlays(params, linkedOverlays(original))
    const restored = initialLayerState(params.get('layer'), false, params.get('overlays'))
    expect(restored.layers.plates).toBeGreaterThan(0)
    expect(restored.layers.plates).toBe(original.layers.plates)
    expect(activeMainLayerId(restored)).toBe('terrain')
    restored.layers.plates = 0
    syncLinkedOverlays(params, linkedOverlays(restored))
    expect(params.has('overlays')).toBe(false)
  })

  it('drops the marker selection when hiding settlements, without changing other settings', () => {
    const params = new URLSearchParams('layer=terrain&overlays=roads,settlements&settlement=s12&sun=45')
    syncLinkedOverlays(params, 'roads')
    expect(Object.fromEntries(params)).toEqual({ layer: 'terrain', overlays: 'roads', sun: '45' })
    syncLinkedOverlays(params, 'roads,settlements')
    expect(params.has('settlement')).toBe(false)
  })

  it('keeps an incoming settlement link until its layer is explicitly hidden', () => {
    const params = new URLSearchParams('settlement=s12')
    for (const overlays of ['', 'roads,settlements', 'settlements']) {
      syncLinkedOverlays(params, overlays)
      expect(params.get('settlement')).toBe('s12')
    }
    syncLinkedOverlays(params, '')
    expect(params.toString()).toBe('')
  })

  it('follows a tutorial on an already mounted map, including backwards', () => {
    let state = initialLayerState('terrain', false)
    state.layers.settlements = 0.42
    for (const layer of ['koppen', 'temperature', 'koppen', 'terrain']) {
      state = applyLayerLink(state, layer, false)
      expect(activeMainLayerId(state)).toBe(layer)
      expect(state.layers.settlements).toBe(0.42)
    }
  })

  it('preserves a panel adjustment when its selection is written to the URL', () => {
    const state = initialLayerState('temperature', false)
    state.layers.temperature = 0.45
    for (const layer of ['temperature', 'not-a-layer', 'epsClouds', null]) {
      expect(applyLayerLink(state, layer, false)).toBe(state)
    }
  })
})

it('preserves independent civilization overlays across projections without selecting unavailable layers', () => {
  const state = initialLayerState('terrain', false, 'roads,temperature,settlements,districts')
  expect(linkedOverlays(state)).toBe('roads,districts,settlements')
  expect(state.layers.temperature).toBe(0)
})
