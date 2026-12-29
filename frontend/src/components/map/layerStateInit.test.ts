import { describe, expect, it } from 'vitest'
import { civilizationOverlays, activeMainLayerId, applyLayerLink, initialLayerState, syncCivilizationOverlays } from './layerStateInit'

describe('global map layer links', () => {
  it('drops the marker selection when hiding settlements, without changing other settings', () => {
    const params = new URLSearchParams('layer=terrain&overlays=roads,settlements&settlement=s12&sun=45')
    syncCivilizationOverlays(params, 'roads')
    expect(Object.fromEntries(params)).toEqual({ layer: 'terrain', overlays: 'roads', sun: '45' })
    syncCivilizationOverlays(params, 'roads,settlements')
    expect(params.has('settlement')).toBe(false)
  })

  it('keeps an incoming settlement link until its layer is explicitly hidden', () => {
    const params = new URLSearchParams('settlement=s12')
    for (const overlays of ['', 'roads,settlements', 'settlements']) {
      syncCivilizationOverlays(params, overlays)
      expect(params.get('settlement')).toBe('s12')
    }
    syncCivilizationOverlays(params, '')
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
  expect(civilizationOverlays(state)).toBe('roads,districts,settlements')
  expect(state.layers.temperature).toBe(0)
})
