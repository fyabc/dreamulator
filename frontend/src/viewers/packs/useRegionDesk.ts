import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { WindowIndex, windowBounds, type WindowEntry } from '../../projects/windowIndex'
import { encodeRegionWindow, regionPackWindow, type RegionWindow } from '../map/regionWindow'
import { lonLatToKm, sameWindow, type PackWindow } from './packCoords'
import { cropSheet, decodeSheet, sheetRegion } from './regionSheet'
import { displayRelief, displayRivers } from './waterDisplay'
import { useElevationPreview } from './useElevationPreview'
import type { RiverHit } from './usePackBrowse'

export type Panel = 'source' | 'refine' | 'export' | 'layers' | 'probe' | 'info' | 'more' | 'repository' | ''
type Params = {
  world: string
  planet: string
  branch: string | null
  enabled: boolean
  request: string | null
  selection: RegionWindow
  frame: PackWindow
  change: (patch: Record<string, string | null>) => void
}

export function contains(frame: PackWindow, point: { lat: number; lon: number }) {
  const { x, y } = lonLatToKm(point, frame)
  return Math.abs(x) <= frame.extentKmX / 2 && Math.abs(y) <= frame.extentKmY / 2
}

export function useRegionDesk({ world, planet, branch, enabled, request, selection, frame, change }: Params) {
  const { t } = useTranslation('map')
  const [panel, show] = useState<Panel>('')
  const [view, move] = useState(selection)
  const [original] = useState(selection)
  const [pick, highlight] = useState<WindowEntry>()
  const [shade, setShade] = useState(true)
  const [water, setWater] = useState(true)
  const [bounds, setBounds] = useState(true)
  const [contours, setContours] = useState(false)
  const [river, mark] = useState<RiverHit>()
  const radius = frame.radiusKm
  const editing = panel === 'refine' || panel === 'export'
  const directory = useQuery({
    queryKey: ['region-directory', world, planet, branch],
    enabled,
    retry: false,
    queryFn: () => api.getRegionCandidates(world, planet, branch),
    staleTime: 60_000,
  })
  const index = useMemo(() => {
    if (!enabled || !directory.data) return
    const entries = Object.entries(directory.data.windows).map(([digest, row]) => ({
      ...row,
      digest,
      tiles: [],
      bytes: 0,
    }))
    return new WindowIndex(entries, radius)
  }, [directory.data, enabled, radius])
  const nearby = useMemo(() => {
    if (!index) return []
    const boxes = windowBounds(
      { lat: view.lat, lon: view.lon, span_km: view.spanKm, span_km_y: view.spanKmY ?? view.spanKm },
      radius,
    )
    return Array.from(new Set(boxes.flatMap((b) => index.visible(b.minX, b.minY, b.maxX, b.maxY))))
  }, [index, radius, view])
  const current = useMemo(() => {
    if (!index) return
    if (request) return index.entries.find((e) => e.digest === request)
    const exact = index
      .visible(frame.centerLon, frame.centerLat, frame.centerLon, frame.centerLat)
      .filter((e) => !e.fallback && sameWindow(frame, regionPackWindow(sheetRegion(e), radius)))
    return exact.length === 1 ? exact[0] : undefined
  }, [request, index, frame, radius])
  const parent = directory.data?.parent
  const sheet = useQuery({
    queryKey: ['region-sheet', world, planet, branch, parent, current?.digest],
    enabled: !!current,
    staleTime: Infinity,
    gcTime: 30_000,
    retry: false,
    queryFn: async () =>
      decodeSheet(
        await api.getRegionSheet(world, planet, current!.digest, branch),
        planet,
        parent!,
        current!,
        radius,
      ),
  })
  const cut = useMemo(
    () => (current && sheet.data ? cropSheet(sheet.data, frame) : null),
    [current, sheet.data, frame],
  )
  const relief = useMemo(() => cut && displayRelief(cut), [cut])
  const rivers = useMemo(() => cut && displayRivers(cut), [cut])
  const style = useMemo(() => ({ shade, contours, water: relief?.mask }), [shade, contours, relief])
  const image = useElevationPreview(relief?.raster ?? null, -1, 1, cut?.sea ?? 0, false, cut, style)
  const picture = cut && image?.tag === cut ? image : null
  const preview = useMemo(
    () => (panel === 'source' && pick ? regionPackWindow(sheetRegion(pick), radius) : undefined),
    [panel, pick, radius],
  )
  const footprints = useMemo(
    () => (bounds ? nearby.slice(0, 100).map((e) => regionPackWindow(sheetRegion(e), radius)) : []),
    [nearby, bounds, radius],
  )
  const activate = (entry?: WindowEntry) => {
    const region = entry ? sheetRegion(entry) : selection
    change({ water: entry?.digest ?? 'off', window: encodeRegionWindow(region), tier: null, layer: null })
    show('')
    mark(undefined)
    highlight(undefined)
  }
  const unavailable =
    !!(request && request !== 'off' && !current && (!enabled || !directory.isPending)) ||
    (!!current && (sheet.isError || (!!sheet.data && !cut)))
  const name = (e: WindowEntry) => (e.tier === 'truth' ? t('desk.world') : e.tier.replace('m', ' m'))
  const label = current && cut ? name(current) : t('desk.world')
  const quality = current?.water_mode === 'display' ? t('desk.display') : t('desk.verified')
  return {
    panel,
    show,
    view,
    move,
    original,
    pick,
    highlight,
    shade,
    setShade,
    water,
    setWater,
    bounds,
    setBounds,
    contours,
    setContours,
    river,
    mark,
    editing,
    nearby,
    current,
    parent: enabled ? parent : undefined,
    cut,
    relief,
    rivers,
    picture,
    preview,
    footprints,
    activate,
    unavailable,
    name,
    label,
    quality,
    entries: index?.entries ?? [],
    failed: enabled && directory.isError,
    loading: (enabled && directory.isPending) || (!!current && sheet.isPending),
    retry: () => {
      if (enabled) void directory.refetch()
      if (current) void sheet.refetch()
    },
  }
}
export type Desk = ReturnType<typeof useRegionDesk>
