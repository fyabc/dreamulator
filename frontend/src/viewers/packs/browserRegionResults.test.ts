import { describe, expect, it } from 'vitest'
import type { ElevationResult, ElevationSource, LocalProject } from '../../projects/elevationProject'
import { browserRegionResults, browserResultsForWindow, matchingBrowserRegionResults,
  readBrowserRefinementWindow } from './browserRegionResults'
import type { PackWindow } from './packCoords'
import { readRefinementWindow } from './useRefinementWindow'

const window: PackWindow = { centerLat: 24.1, centerLon: -180, radiusKm: 6371, extentKmX: 150, extentKmY: 150,
  projection: 'azimuthal_equidistant' }
const location = { planet: 'planet_terra', branch: 'tilt-6344' }

function resultPair(id: string, locationOverride: Partial<NonNullable<ElevationSource['location']>> = {}, frame: Partial<PackWindow> = {}) {
  const data = { width: 1, height: 1, data: new Blob([new Float32Array([5])]) }
  const source: ElevationSource = { ...data, id: `${id}-source`, name: 'Original', kind: 'elevation-source',
    frame: { window: { ...window, ...frame }, min: 0, max: 10, sea: 0, sourceStepKm: 10 }, location: { ...location, ...locationOverride } }
  const result: ElevationResult = { ...data, id, name: 'Redrawn', kind: 'elevation-result', sourceId: source.id,
    settings: { recipe: { method: 'redraw', seed: 314, residualGain: 1 }, recommendation: 'redraw',
      manifestSha256: 'a'.repeat(64), nativeSpacingKm: 10 } }
  return [source, result]
}

describe('browser regional result choices', () => {
  it('renders the saved 90 m overlap after moving and resizing and fills the rest with original elevation', async () => {
    const oldWindow = { ...window, centerLat: 40, centerLon: 23, extentKmX: 46, extentKmY: 46 }
    const moved = { ...oldWindow, centerLat: 39.99, centerLon: 22.91, extentKmX: 62, extentKmY: 49 }
    const [source, layer] = resultPair('90m', {}, oldWindow)
    const other = resultPair('other', { branch: 'other' }, oldWindow)
    const project: LocalProject = {
      id: 'earth', name: 'Earth', published: true, updatedAt: 1, layers: [source, layer, ...other],
    }
    const tiles = browserRegionResults(project, location)
    expect(matchingBrowserRegionResults(project, location, moved)).toEqual([])
    expect(browserResultsForWindow(tiles, moved, '30m')).toEqual([])
    const matching = browserResultsForWindow(tiles, moved, '90m')
    expect(matching).toEqual([{ source, layer }])
    const original = { width: 1, height: 1, values: Float32Array.of(-10) }
    const result = await readBrowserRefinementWindow(original, moved, matching)
    expect(result?.values[0]).toBe(-10)
    expect(result?.values[Math.floor(result!.height / 2) * result!.width + result!.width / 2]).toBe(5)
    expect(original.values[0]).toBe(-10)
    expect(await readBrowserRefinementWindow(original, oldWindow, matching)).toMatchObject({ width: 1, height: 1 })

    const server = { ...original, values: Float32Array.of(-30) }
    const readRepository = async () => server
    expect(await readRefinementWindow(moved, original, matching, false, readRepository)).toBe(server)
    const combined = await readRefinementWindow(moved, original, matching, true, readRepository)
    expect(combined?.values[0]).toBe(-30)
    expect(combined?.values.includes(5)).toBe(true)
    expect(await readRefinementWindow(moved, original, matching, false, async () => null)).toEqual(result)
  })

  it('only lists results from the same location and frame, including an equivalent antimeridian longitude', () => {
    const [source, layer] = resultPair('matching', {}, { centerLon: 180 })
    const project: LocalProject = { id: 'earth', name: 'Earth', published: true, updatedAt: 1, layers: [source, layer,
      ...resultPair('other-branch', { branch: 'main' }), ...resultPair('other-planet', { planet: 'moon' }),
      ...resultPair('other-center', {}, { centerLat: 23 }), ...resultPair('other-size', {}, { extentKmY: 140 }),
      ...resultPair('other-radius', {}, { radiusKm: 6000 }), ...resultPair('other-projection', {}, { projection: undefined })] }

    expect(matchingBrowserRegionResults(project, location, window)).toEqual([{ layer, source }])
    expect(matchingBrowserRegionResults({ ...project, published: undefined }, location, window)).toEqual([])
  })

  it('keeps a browser world’s results scoped to the climate trial used in refinement', () => {
    const selected = { ...location, branch: null, climateResult: 'current' }
    const [source, layer] = resultPair('matching', selected)
    const project: LocalProject = { id: 'self-made', name: 'Self-made', updatedAt: 1, creationSnapshot: new Blob(),
      layers: [source, layer, ...resultPair('old', { ...selected, climateResult: 'old' })] }
    expect(matchingBrowserRegionResults(project, selected, window)).toEqual([{ layer, source }])
    expect(matchingBrowserRegionResults(project, { ...selected, climateResult: undefined }, window)).toEqual([])
  })
})
