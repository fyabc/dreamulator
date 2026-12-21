import { openProjectRaster, type ElevationResult, type ElevationSource, type LocalProject } from '../../projects/elevationProject'
import { browserRegionTiles } from '../../projects/projectStore'
import { interpolate, resizeElevation, type ElevationRaster } from './elevationRaster'
import { lonLatToKm, pxToLonLat, sameWindow, type PackWindow } from './packCoords'
import { coarseKmForTier, terrainModelHashFor, type TerrainTier } from './terrainModelSource'

export const currentBrowserRefinement = 'current-browser-refinement'

export function browserRegionResults(project: LocalProject | null | undefined,
  location: NonNullable<ElevationSource['location']>) {
  if (!project || (!project.published && (!project.creationSnapshot ||
    (project.creationKind === 'starter' && !project.build)))) return []
  return browserRegionTiles(project, location.planet, location.branch)
    .filter(({ source }) => source.location?.climateResult === location.climateResult)
}

function sameResultFrame(frame: PackWindow, window: PackWindow) {
  return frame.radiusKm === window.radiusKm && frame.projection === window.projection &&
    (frame.centerLon - window.centerLon) % 360 === 0 && sameWindow(frame, { ...window, centerLon: frame.centerLon })
}

export function matchingBrowserRegionResults(project: LocalProject | null | undefined,
  location: NonNullable<ElevationSource['location']>, window: PackWindow) {
  return browserRegionResults(project, location).filter(({ source }) => sameResultFrame(source.frame.window, window))
}

export function browserResultTier(settings: Partial<Pick<ElevationResult['settings'], 'coarseKm' | 'manifestSha256'>>): TerrainTier {
  return settings.coarseKm === coarseKmForTier('30m') || settings.manifestSha256 === terrainModelHashFor('30m')
    ? '30m' : '90m'
}

export function browserResultsForWindow(results: ReturnType<typeof browserRegionResults>, window: PackWindow, tier: string) {
  const radius = Math.hypot(window.extentKmX, window.extentKmY) / 2
  return results.filter(({ layer, source }) => {
    const frame = source.frame.window
    if (frame.radiusKm !== window.radiusKm || browserResultTier(layer.settings) !== tier) return false
    const center = lonLatToKm({ lon: frame.centerLon, lat: frame.centerLat }, window)
    return Math.hypot(center.x, center.y) <= radius + Math.hypot(frame.extentKmX, frame.extentKmY) / 2
  })
}

export async function readBrowserRefinementWindow(original: ElevationRaster, window: PackWindow,
  results: ReturnType<typeof browserRegionResults>): Promise<ElevationRaster | null> {
  if (!results.length) return null
  const newest = results[results.length - 1]
  if (sameResultFrame(newest.source.frame.window, window)) return openProjectRaster(newest.layer)
  // Newer results take precedence where windows intersect.
  const tiles = await Promise.all([...results].reverse().map(async ({ layer, source }) => ({
    raster: await openProjectRaster(layer), frame: source.frame.window,
  })))
  const scale = 512 / Math.max(window.extentKmX, window.extentKmY)
  const width = Math.max(1, Math.round(window.extentKmX * scale))
  const height = Math.max(1, Math.round(window.extentKmY * scale))
  const values = resizeElevation(original, width, height).values.slice()
  let covered = false
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const point = pxToLonLat(col, row, width, height, window)
      for (const { raster, frame } of tiles) {
        const { x, y } = lonLatToKm(point, frame)
        if (!(Math.abs(x) <= frame.extentKmX / 2 && Math.abs(y) <= frame.extentKmY / 2)) continue
        values[row * width + col] = interpolate(raster,
          (x / frame.extentKmX + 0.5) * raster.width - 0.5,
          (0.5 - y / frame.extentKmY) * raster.height - 0.5)
        covered = true
        break
      }
    }
  }
  return covered ? { width, height, values } : null
}
