import { useCallback, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { CityCatalogEntry } from '../../api/city'
import { cityWindows } from './exploreCitySelection'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { WindowIndex } from '../../projects/windowIndex'
import { regionPackWindow, encodeRegionWindow } from '../map/regionWindow'
import { sheetRegion } from '../packs/regionSheet'
import { insideFlight } from './flightSurface'

export function useFlightSources(
  world: string,
  planet: string,
  branch: string | null,
  radius: number,
  enabled: boolean,
  staticSheets: boolean,
  request: string | null,
  lat: number,
  lon: number,
  cities?: CityCatalogEntry[],
  entryKey?: string,
) {
  const available = enabled && (!isStaticMode() || staticSheets) && request !== 'off'
  const directory = useQuery({
    queryKey: ['region-directory', world, planet, branch],
    enabled: available,
    retry: false,
    staleTime: 60000,
    queryFn: () => api.getRegionCandidates(world, planet, branch),
  })
  const sources = useMemo(() => {
    const data = directory.data
    if (!available || !data) return
    // An explicit version must never silently resolve to a different revision.
    const priority = cityWindows(cities, data, entryKey)
    const rank = (digest: string) => priority.get(digest) ?? 0
    const entries = Object.entries(data.windows)
      .filter(([key, row]) => (request ? key === request : !row.fallback))
      .map(([digest, row]) => ({ ...row, digest, bytes: 0, tiles: [] }))
    const candidates = new WindowIndex(entries, radius)
    const selected = request ? entries : entries.filter(entry => {
      const { lon, lat } = entry.view
      const own = rank(entry.digest)
      return !candidates.visible(lon, lat, lon, lat).some(other => {
        const rival = rank(other.digest)
        if (other === entry || rival < own) return false
        // Ordinary ambiguous windows still need an explicit selection.
        // For equal city priorities the worker also breaks ties by digest.
        if (own && rival === own && other.digest > entry.digest) return false
        return insideFlight(regionPackWindow(sheetRegion(other), radius), lon, lat)
      })
    })
    const flights = selected.map((entry) => ({
      entry,
      priority: rank(entry.digest),
      planet,
      parent: data.parent,
      url: api.flightSheetUrl(world, planet, entry.digest, branch),
    }))
    return {
      parent: data.parent,
      rank,
      index: new WindowIndex(selected, radius),
      surround: new WindowIndex(selected, radius / 2),
      flights,
      byId: new Map(selected.map((e) => [e.digest, e])),
    }
  }, [directory.data, available, world, planet, branch, radius, request, cities, entryKey])
  const [loaded, setLoaded] = useState<Record<string, boolean>>({})
  const onFlight = useCallback(
    (digest: string, ok: boolean) => setLoaded((old) => (old[digest] === ok ? old : { ...old, [digest]: ok })),
    [],
  )
  const current = sources?.index
    .visible(lon, lat, lon, lat)
    .sort((a, b) => sources.rank(b.digest) - sources.rank(a.digest) || a.digest.localeCompare(b.digest))
    .find((e) => insideFlight(regionPackWindow(sheetRegion(e), radius), lon, lat))
  const edge =
    !current &&
    sources?.surround.visible(lon, lat, lon, lat).some((entry) => {
      if (!loaded[entry.digest] || !entry.pair) return false
      const frame = regionPackWindow(sheetRegion(entry), radius)
      return insideFlight({ ...frame, extentKmX: frame.extentKmX * 2, extentKmY: frame.extentKmY * 2 }, lon, lat)
    })
  const failed = !!(
    (available && directory.isError) ||
    (request && request !== 'off' && (!available || !directory.isPending) && !sources?.flights.length) ||
    (current && loaded[current.digest] === false)
  )
  const link = (digest: string, origin?: string) => {
    const entry = sources?.byId.get(digest)
    if (!entry) return
    const params = new URLSearchParams({
      world,
      planet,
      radius: String(radius),
      water: digest,
      window: origin ?? encodeRegionWindow(sheetRegion(entry)),
    })
    if (branch) params.set('branch', branch)
    return '/packs?' + params.toString()
  }
  return {
    edge,
    parent: sources?.parent,
    entries: sources?.byId,
    loaded,
    flights: sources?.flights,
    pending: available && directory.isPending,
    failed,
    current,
    onFlight,
    status: current && loaded[current.digest],
    link,
  }
}
