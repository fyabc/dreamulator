import { describe, expect, it } from 'vitest'
import { SETTLEMENT_TIER_ORDER, type SettlementDocument, type SettlementRecord, type SettlementTier } from '../../api/settlements'
import {
  placeSettlementLabels, settlementLabelStyle,
  nearestSettlementMarker,
  projectGlobeSettlementMarkers,
  projectSettlementMarkers,
  settlementLabelMarkers,
  settlementLabelRankForGlobeDistance,
  settlementLabelRankForZoom,
  settlementMarkerColor,
  settlementMarkerPolygon,
  settlementMarkerRadius,
  settlementMarkerShape,
  settlementMatchesFunction,
  settlementMinRankForGlobeDistance,
  settlementMinRankForZoom,
  settlementTierRank,
  type SettlementMarkerShape,
} from './settlementLayer'

function record(id: string, tier: SettlementTier, lon: number, population = 1000): SettlementRecord {
  return {
    id,
    cell_id: Number(id.replace(/\D/g, '')),
    lon,
    lat: 0,
    cell_lon: lon,
    cell_lat: 0,
    site: { lon, lat: 0, precision: 'cell_centroid', elevation_m: 100 },
    tier,
    population,
    supported_population: population * 10,
    rural_population: population * 9,
    functions: ['farm'],
    primary_function: 'farm',
    water_source: { kind: 'ocean', basis: 'mesh_shore', cell_id: 1, distance_km: null, evidence: {} },
    hinterland: { cell_count: 1, area_km2: 1000, cell_ids: [Number(id.replace(/\D/g, ''))], capacity_persons: population * 10 },
    scores: {},
    parent: null,
    source: 'generated',
  }
}

function doc(records: SettlementRecord[]): SettlementDocument {
  return {
    schema: 'settlements-v3',
    planet: { id: 'p', name: 'P' },
    algorithm: { name: 'test', version: 1 },
    config: {},
    inputs: {},
    summary: {
      n_settlements: records.length,
      total_population: 0,
      total_supported_population: 0,
      by_tier: {},
      by_function: {},
      excluded_candidates: {},
      violations: 0,
    },
    settlements: records,
  }
}

const project = (lon: number) => ({ x: lon + 180, y: 100 })

describe('settlementLayer', () => {
  it('shows larger centres first and reveals smaller tiers with zoom', () => {
    expect(settlementMinRankForZoom(1)).toBe(4)
    expect(settlementMinRankForZoom(3)).toBe(3)
    expect(settlementMinRankForZoom(4)).toBe(2)
    expect(settlementMinRankForZoom(7)).toBe(1)
    expect(settlementMinRankForZoom(12)).toBe(1)
    const markers = projectSettlementMarkers(
      doc([record('c1', 'metropolis', 0), record('c2', 'town', 10), record('c3', 'hamlet', 20)]),
      1, project, 400, 200,
    )
    expect(markers.map((m) => m.record.id)).toEqual(['c1'])
    const zoomed = projectSettlementMarkers(
      doc([record('c1', 'metropolis', 0), record('c2', 'town', 10), record('c3', 'hamlet', 20)]),
      12, project, 400, 200,
    )
    expect(zoomed.map((m) => m.record.id)).toEqual(['c1', 'c2', 'c3'])
  })

  it('always keeps the selected settlement and culls off-screen markers', () => {
    const markers = projectSettlementMarkers(
      doc([record('c1', 'metropolis', 0), record('c2', 'hamlet', 20), record('c3', 'hamlet', 300)]),
      1, project, 400, 200, 'c2',
    )
    expect(markers.map((m) => m.record.id)).toEqual(['c1', 'c2'])
  })

  it('finds the nearest marker within its hit radius', () => {
    const markers = projectSettlementMarkers(
      doc([record('c1', 'metropolis', 0), record('c2', 'village', 20)]),
      12, project, 400, 200,
    )
    expect(nearestSettlementMarker(markers, 180.2, 100.1)?.record.id).toBe('c1')
    expect(nearestSettlementMarker(markers, 250, 180)).toBeNull()
    expect(nearestSettlementMarker(markers, 200, 100)?.record.id).toBe('c2')
  })

  it('projects globe markers with distance-based LOD and back-face culling', () => {
    expect(settlementMinRankForGlobeDistance(2.8)).toBe(4)
    expect(settlementMinRankForGlobeDistance(2.3)).toBe(3)
    expect(settlementMinRankForGlobeDistance(1.9)).toBe(2)
    expect(settlementMinRankForGlobeDistance(1.5)).toBe(1)
    expect(settlementMinRankForGlobeDistance(1.1)).toBe(1)
    const records = [
      record('c1', 'metropolis', 0),
      record('c2', 'town', 10),
      record('c3', 'hamlet', 20),
    ]
    const projectGlobe = (lon: number, _lat: number, out: { x: number; y: number; edgeFade: number }) => {
      if (lon > 15) return false
      out.x = 200 + lon
      out.y = 100
      out.edgeFade = 1
      return true
    }
    const overview = projectGlobeSettlementMarkers(doc(records), 2.8, projectGlobe, 400, 200)
    expect(overview.map((m) => m.record.id)).toEqual(['c1'])
    const close = projectGlobeSettlementMarkers(doc(records), 1.1, projectGlobe, 400, 200)
    expect(close.map((m) => m.record.id)).toEqual(['c1', 'c2'])
    expect(close[0].radius).toBeGreaterThan(settlementMarkerRadius('metropolis'))
    const selected = projectGlobeSettlementMarkers(doc(records), 2.8, projectGlobe, 400, 200, 'c2')
    expect(selected.map((m) => m.record.id)).toEqual(['c1', 'c2'])
  })

  it('maps tiers and primary functions to sizes and colours', () => {
    expect(settlementMarkerRadius('city')).toBeGreaterThan(settlementMarkerRadius('hamlet'))
    expect(settlementMarkerColor(record('c1', 'town', 0))).toBe('#7bc96f')
    expect(settlementMarkerColor({ ...record('c2', 'town', 0), primary_function: 'port' })).toBe('#38bdf8')
  })

  it('gives every tier a distinct silhouette and clearly separated sizes', () => {
    const tiers = ['village', 'town', 'city', 'metropolis'] as const
    const shapes = tiers.map(settlementMarkerShape)
    expect(new Set(shapes).size).toBe(tiers.length)
    for (let i = 1; i < tiers.length; i++) {
      const ratio = settlementMarkerRadius(tiers[i]) / settlementMarkerRadius(tiers[i - 1])
      expect(ratio).toBeGreaterThan(1.3)
    }
    const expected: Record<SettlementMarkerShape, number> = {
      diamond: 4, triangle: 3, square: 4, star: 10,
    }
    for (const tier of tiers) {
      expect(settlementMarkerPolygon(tier, 0, 0, 5)).toHaveLength(expected[settlementMarkerShape(tier)])
    }
    const area = (tier: SettlementTier) => {
      const points = settlementMarkerPolygon(tier, 0, 0, settlementMarkerRadius(tier))
      let sum = 0
      for (let i = 0; i < points.length; i++) {
        const [x1, y1] = points[i]
        const [x2, y2] = points[(i + 1) % points.length]
        sum += x1 * y2 - x2 * y1
      }
      return Math.abs(sum) / 2
    }
    for (let i = 1; i < tiers.length; i++) {
      expect(area(tiers[i]) / area(tiers[i - 1])).toBeGreaterThan(1.25)
    }
    expect(area('metropolis') / area('city')).toBeGreaterThan(1.5)
  })

  it('shows both village sources together at the same distance with the same symbol', () => {
    const all = doc([record('a', 'village', 0), record('b', 'hamlet', 18)])
    expect(SETTLEMENT_TIER_ORDER).toEqual(['metropolis', 'city', 'town', 'village'])
    expect(settlementTierRank('hamlet')).toBe(settlementTierRank('village'))
    expect(settlementLabelStyle('hamlet')).toBe(settlementLabelStyle('village'))
    expect(settlementMarkerPolygon('hamlet', 0, 0, settlementMarkerRadius('hamlet')))
      .toEqual(settlementMarkerPolygon('village', 0, 0, settlementMarkerRadius('village')))
    const min = settlementTierRank('village')
    const flat = projectSettlementMarkers(all, 7, project, 400, 200, null, min)
    const globe = projectGlobeSettlementMarkers(all, 1.5, (lon, _lat, out) => {
      out.x = 200 + lon
      out.y = 100
      out.edgeFade = 1
      return true
    }, 400, 200, null, min)
    expect(flat.map(m => m.record.id).sort()).toEqual(['a', 'b'])
    expect(globe.map(m => m.record.id).sort()).toEqual(['a', 'b'])
  })

  it('applies the minimum tier filter on top of zoom LOD', () => {
    const records = [
      record('c1', 'metropolis', 0),
      record('c2', 'city', 5),
      record('c3', 'town', 10),
      record('c4', 'village', 15),
      record('c5', 'hamlet', 20),
    ]
    const all = doc(records)
    const townPlus = projectSettlementMarkers(all, 12, project, 400, 200, null, settlementTierRank('town'))
    expect(townPlus.map((m) => m.record.id)).toEqual(['c1', 'c2', 'c3'])
    // Zoom LOD still hides smaller tiers when zoomed out, even if filter allows all.
    const zoomedOut = projectSettlementMarkers(all, 1, project, 400, 200, null, settlementTierRank('hamlet'))
    expect(zoomedOut.map((m) => m.record.id)).toEqual(['c1'])
    const selected = projectSettlementMarkers(all, 1, project, 400, 200, 'c5', settlementTierRank('town'))
    expect(selected.map((m) => m.record.id)).toContain('c5')
    const globeTownPlus = projectGlobeSettlementMarkers(
      all, 1.1, (_lon, _lat, out) => { out.x = 200; out.y = 100; out.edgeFade = 1; return true },
      400, 200, null, settlementTierRank('town'),
    )
    expect(globeTownPlus.map((m) => m.record.id).sort()).toEqual(['c1', 'c2', 'c3'])
  })

  it('filters markers by primary function and keeps the selected one visible', () => {
    const farmDoc = doc([
      record('c1', 'city', 0),
      { ...record('c2', 'city', 10), primary_function: 'port' },
      { ...record('c3', 'town', 20), primary_function: 'admin' },
    ])
    const portOnly = projectSettlementMarkers(farmDoc, 12, project, 400, 200, null, 1, ['port'])
    expect(portOnly.map((m) => m.record.id)).toEqual(['c2'])
    const selectedFarm = projectSettlementMarkers(farmDoc, 12, project, 400, 200, 'c1', 1, ['port'])
    expect(selectedFarm.map((m) => m.record.id)).toEqual(['c1', 'c2'])
    const globeAdmin = projectGlobeSettlementMarkers(
      farmDoc, 1.1, (_lon, _lat, out) => { out.x = 100; out.y = 100; out.edgeFade = 1; return true },
      400, 200, null, 1, ['admin'],
    )
    expect(globeAdmin.map((m) => m.record.id)).toEqual(['c3'])
    expect(settlementMatchesFunction(farmDoc.settlements[0], null)).toBe(true)
    expect(settlementMatchesFunction(farmDoc.settlements[0], [])).toBe(false)
  })

  it('reserves space for the selection and avoids overlapping names on both projections', () => {
    const markers = ['a', 'b', 'c'].map(id => ({
      record: record(id, 'city', 0), x: 100, y: 18, radius: 7, color: 'red',
    }))
    const { names: placed } = placeSettlementLabels(markers, 200, 36, 'c', row => row.id, () => 44)
    expect(placed.map(item => item.text)).toEqual(['c', 'a'])
    expect(placed[0].left).toBeGreaterThan(placed[1].right)
    expect(placeSettlementLabels(markers, 120, 36, 'c', row => row.id, () => 44).names
      .map(item => item.text)).toEqual(['c'])
  })

  it('sparsifies labels by zoom, always labels the selection and caps the count', () => {
    expect(settlementLabelRankForZoom(1)).toBe(4)
    expect(settlementLabelRankForZoom(3.5)).toBe(3)
    expect(settlementLabelRankForZoom(7)).toBe(2)
    expect(settlementLabelRankForZoom(13)).toBe(1)
    expect(settlementLabelRankForZoom(25)).toBe(1)
    expect(settlementLabelRankForGlobeDistance(2.8)).toBe(4)
    expect(settlementLabelRankForGlobeDistance(2.1)).toBe(3)
    expect(settlementLabelRankForGlobeDistance(1.7)).toBe(2)
    expect(settlementLabelRankForGlobeDistance(1.4)).toBe(1)
    expect(settlementLabelRankForGlobeDistance(1.2)).toBe(1)

    const records = [
      record('c1', 'metropolis', 0),
      record('c2', 'metropolis', 5),
      record('c3', 'town', 10),
    ]
    const markers = projectSettlementMarkers(doc(records), 12, project, 400, 200)
    expect(settlementLabelMarkers(markers, 4).map((m) => m.record.id)).toEqual(['c1', 'c2'])
    expect(settlementLabelMarkers(markers, 4, 'c3').map((m) => m.record.id)).toEqual(['c1', 'c2', 'c3'])
    expect(settlementLabelMarkers(markers, 1, null, 2).map((m) => m.record.id)).toEqual(['c1', 'c2'])
  })
})


it('sizes and measures all four tiers with the font used to paint them', () => {
  const styles = SETTLEMENT_TIER_ORDER.map(settlementLabelStyle)
  expect(styles.map(s => s.size)).toEqual([18, 15, 13, 12])
  expect(new Set(styles.map(s => s.color)).size).toBe(4)
  const markers = SETTLEMENT_TIER_ORDER.map((tier, i) => ({
    record: record(String(i), tier, 0), x: 50, y: i * 40 + 30, radius: 10, color: 'red',
  }))
  const { names } = placeSettlementLabels(markers, 260, 220, null, row => row.id === '1' ? '云华' : 'Longplace',
    (text, font) => text.length * parseInt(font.split(' ')[1]))
  expect(names).toHaveLength(4)
  expect(names[0].right - names[0].left).toBe(162)
  expect(names[1].right - names[1].left).toBe(30)
  expect(nearestSettlementMarker(markers, 210, 30, 10, names)).toBe(markers[0])
  expect(nearestSettlementMarker(markers, 210, 45, 10, names)).toBeNull()
})

it('flips away from unlabelled symbols and accounts for the height of both names', () => {
  const city = { record: record('1', 'city', 0), x: 100, y: 30, radius: 7, color: 'red' }
  const town = { ...city, record: record('2', 'town', 0), y: 48 }
  const hidden = { ...city, record: record('3', 'village', 0), x: 140, radius: 3 }
  const { names } = placeSettlementLabels([city, town], 250, 100, null, row => row.id, () => 48, [city, town, hidden])
  expect(names[0].right).toBeLessThan(city.x)
  expect(names[1].left).toBeGreaterThan(town.x)
})

it('keeps a major name in a dense belt and removes only the displaced symbol from picking', () => {
  const metro = { record: record('a', 'metropolis', 0), x: 100, y: 20, radius: 12, color: 'red' }
  const left = { ...metro, record: record('b', 'village', 0), x: 60 }
  const right = { ...metro, record: record('c', 'town', 0), x: 140 }
  const { names, markers } = placeSettlementLabels([metro, right, left], 200, 40, null, r => r.id, () => 50)
  expect(markers).toEqual([metro, left])
  expect(names[0].marker).toBe(metro)
  expect(nearestSettlementMarker(markers, 140, 20, 10, names)).toBe(metro)
})
