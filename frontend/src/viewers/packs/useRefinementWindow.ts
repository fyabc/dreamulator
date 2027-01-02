import { useQuery } from '@tanstack/react-query'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { useComputeBackendStore } from '../../stores/computeBackendStore'
import { openNativeSurface } from '../../td-core/nativeSurface'
import { browserResultsForWindow, readBrowserRefinementWindow, type browserRegionResults } from './browserRegionResults'
import { readElevationNpy, type ElevationRaster } from './elevationRaster'
import type { PackWindow } from './packCoords'
import { browserTileScope, listBrowserRefinementTiles, sampleBrowserRefinementTiles,
  type BrowserRepositoryTile, type BrowserTileScope } from './browserRefinementTiles'
import type { TerrainTier } from './terrainModelSource'
import { nativeAssetReader, nativeRefinementDisplay, sampleNativeRefinement, type RefinementRaster } from './nativeRefinementWindow'

type BrowserTiles = ReturnType<typeof browserRegionResults>

export async function readRefinementWindow(window: PackWindow, original: ElevationRaster | undefined,
  browserTiles: BrowserTiles, preferBrowser: boolean, readRepository?: () => Promise<ElevationRaster | null>,
  fixed?: { tier: TerrainTier; tiles: BrowserRepositoryTile[] }) {
  const readBrowser = async (base: ElevationRaster) => {
    const raster = fixed && await sampleBrowserRefinementTiles(window, base, fixed.tier, fixed.tiles)
    return raster ?? readBrowserRefinementWindow(base, window, browserTiles)
  }
  let repository: ElevationRaster | null
  try {
    repository = await readRepository?.() ?? null
  } catch (error) {
    // An API outage need not hide a browser result when that backend was selected.
    if (preferBrowser && original) {
      const cached = await readBrowser(original)
      if (cached) return cached
    }
    throw error
  }
  if (repository && !preferBrowser) return repository
  const base = repository ?? original
  if (base) return await readBrowser(base) ?? repository
  return repository
}

/** Both site modes provide the same authority and optional display transition. */
export const browserTileQueryKey = (scope: BrowserTileScope) => ['browser-refinement-tiles', browserTileScope(scope)] as const

export function useRefinementSources(scope: BrowserTileScope, nativeRevision?: string) {
  const { world, planet, branch } = scope
  const staticMode = isStaticMode()
  const preferred = useComputeBackendStore(state => state.preferred.terrain)
  const preferBrowser = staticMode || preferred === 'webgpu'
  const inventory = useQuery({
    queryKey: browserTileQueryKey(scope),
    queryFn: () => listBrowserRefinementTiles(scope),
    retry: false,
  })
  const native = useQuery({
    queryKey: ['native-terrain', world, planet, branch, nativeRevision],
    enabled: nativeRevision !== undefined,
    queryFn: async () => {
      const url = new URL(api.nativeTerrainUrl(world, planet, 'native.json', branch), document.baseURI).href
      const surface = await openNativeSurface(nativeAssetReader(url), nativeRevision)
      return { ...nativeRefinementDisplay(surface), url, revision: nativeRevision }
    },
    retry: false,
    staleTime: Infinity,
  })
  return { inventory, native, preferBrowser }
}

export function useRefinementWindow(scope: BrowserTileScope,
  window: PackWindow, tier: string, browserTiles: BrowserTiles, original?: ElevationRaster, nativeRevision?: string, buildRevision?: string) {
  const { world, planet, branch } = scope
  const staticMode = isStaticMode()
  const { inventory, native, preferBrowser } = useRefinementSources(scope, nativeRevision)
  const fixed = (inventory.data ?? []).filter(tile => tile.tier === tier && tile.radiusKm === window.radiusKm)
  const overlapping = browserResultsForWindow(browserTiles, window, tier)
  const usableBrowser = !!original && (overlapping.length > 0 || fixed.length > 0)
  const selectedTier = tier === '90m' || tier === '30m' ? tier : null
  const raster = useQuery<RefinementRaster | null>({
    queryKey: ['refinementRepoWindow', world, planet, branch, window, tier, preferBrowser, usableBrowser,
      inventory.dataUpdatedAt, overlapping.map(({ layer }) => layer.id), nativeRevision, native.dataUpdatedAt,
      Boolean(original), scope.climateResult, buildRevision],
    enabled: selectedTier !== null && (!staticMode || usableBrowser || (!!native.data && !!original)),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    queryFn: async () => {
      const regular = await readRefinementWindow(window, original, overlapping, preferBrowser, staticMode ? undefined : async () => {
        const { centerLat, centerLon, extentKmX, extentKmY } = window
        const blob = await api.getRefinementRepoWindow(world, planet, centerLat, centerLon, extentKmX, tier, 512, branch, extentKmY)
        return blob ? readElevationNpy(await blob.arrayBuffer()) : null
      }, selectedTier ? { tier: selectedTier, tiles: fixed } : undefined)
      const base = regular ?? original
      if (!native.data || !base || !selectedTier) return regular
      return await sampleNativeRefinement(native.data, window, base, selectedTier) ?? regular
    },
  })
  return { raster, preferBrowser, inventory, native }
}
