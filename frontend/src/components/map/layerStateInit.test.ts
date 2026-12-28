import { describe, expect, it } from 'vitest'
import { civilizationOverlays, activeMainLayerId, applyLayerLink, initialLayerState } from './layerStateInit'

describe('global map layer links', () => {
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
