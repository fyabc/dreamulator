import { flightBoxes, type FlightField } from './flightSurface'
import { bindNativeSurface, type NativeLevel } from '../../td-core/nativeSurface'
import { nativeTransition } from '../../td-core/nativeTransition'
import { lonLatToKm, type PackWindow } from '../packs/packCoords'
import { browserTileCharts, sampleBrowserRefinementTiles } from '../packs/browserRefinementTiles'
import { nativeAssetReader, nativeCoverage } from '../packs/nativeRefinementWindow'
import type { ElevationRaster } from '../packs/elevationRaster'
import type { ExploreRefinementSources } from './exploreTileProtocol'

export interface CoverageBox {
  id: string
  priority?: number
  latMin: number
  latMax: number
  lonMin: number
  lonMax: number
  load?: (window: PackWindow, width: number) => Promise<ElevationRaster | null>
  frame?: PackWindow
  flight?: () => Promise<FlightField>
  nativeWeight?: (lat: number, lon: number) => number
}

export function exploreCoverage(sources: ExploreRefinementSources, repository: CoverageBox[],
  tier: string, radiusKm: number): CoverageBox[] {
  if (sources.flights?.length) return sources.flights.flatMap(f=>flightBoxes(f,radiusKm))
  if (tier !== '90m' && tier !== '30m') return repository
  const { native, browserTiles, preferBrowser } = sources
  const adopted: CoverageBox[] = []
  if (native && native.manifest.radius_km === radiusKm) {
    const surface = bindNativeSurface(native.manifest, nativeAssetReader(native.url))
    const weight = nativeTransition(native.manifest)
    const levels: NativeLevel[] = tier === '30m' ? ['30m', '90m', 'intermediate'] : ['90m', 'intermediate']
    for (const level of levels) {
      for (const box of nativeCoverage(native.manifest, level)) {
        const record = native.manifest.records[box.key]
        const [top, left, bottom, right] = record.box_yx
        adopted.push({
          id: `native/${native.revision}/${box.key}`, latMin: box.lat_min, latMax: box.lat_max,
          lonMin: box.lon_min, lonMax: box.lon_max,
          nativeWeight: (lat, lon) => weight(level, lat, lon),
          load: async () => ({ width: right - left, height: bottom - top, values: await surface.asset(record) }),
        })
      }
    }
  }
  const browser = browserTileCharts(browserTiles, tier).flatMap(chart => chart.tile_boxes.map(box => {
    return {
      id: `browser/${chart.chart_id}/${box.tile_row}/${box.tile_col}`,
      latMin: box.lat_min, latMax: box.lat_max, lonMin: box.lon_min, lonMax: box.lon_max,
      load: (window: PackWindow, width: number) => sampleBrowserRefinementTiles(window,
        { width: 1, height: 1, values: Float32Array.of(NaN) }, tier, browserTiles, width),
    }
  }))
  return preferBrowser ? [...adopted, ...browser, ...repository] : [...adopted, ...repository, ...browser]
}

export function exploreWindow(box: CoverageBox, radiusKm: number): PackWindow {
  const centerLat = (box.latMin + box.latMax) / 2
  const centerLon = (box.lonMin + box.lonMax) / 2
  const kmPerDegree = Math.PI * radiusKm / 180
  const extentKmX = (box.lonMax - box.lonMin) * kmPerDegree * Math.cos(centerLat * Math.PI / 180)
  const extentKmY = (box.latMax - box.latMin) * kmPerDegree
  if (box.nativeWeight) return { centerLat, centerLon, radiusKm, extentKmX, extentKmY }
  // Exact geographic tile box in the tangent-plane projection: padding to a
  // square max-dimension window spilled into neighbouring repository files and
  // triggered costly truth fallback tiles on every jump.
  return { centerLat, centerLon, radiusKm, extentKmX, extentKmY, projection: 'azimuthal_equidistant' }
}

export function explorePixel(window: PackWindow, lon: number, lat: number, width: number, height: number) {
  return explorePixelAtOffset(window, lonLatToKm({ lon, lat }, window), width, height)
}

export function explorePixelAtOffset(
  window: PackWindow, offset: { x: number; y: number }, width: number, height: number,
) {
  const east = offset.x / window.extentKmX + 0.5
  const south = 0.5 - offset.y / window.extentKmY
  if (east < 0 || east >= 1 || south < 0 || south >= 1) return null
  return { col: Math.max(0, Math.min(width - 1, east * width - 0.5)),
    row: Math.max(0, Math.min(height - 1, south * height - 0.5)) }
}

export function intersects(box: CoverageBox, west: number, east: number, south: number, north: number) {
  return box.latMax >= south && box.latMin <= north &&
    ((box.lonMax >= west && box.lonMin <= east) || (box.lonMax >= west + 360 && box.lonMin <= east + 360) ||
      (box.lonMax >= west - 360 && box.lonMin <= east - 360))
}
