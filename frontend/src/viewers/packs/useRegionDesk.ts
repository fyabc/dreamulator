import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { WindowIndex, windowBounds, type WindowEntry } from '../../projects/windowIndex'
import { waterQualityKey } from '../../api/terrainWater'
import { encodeRegionWindow, regionPackWindow, type RegionWindow } from '../map/regionWindow'
import { lonLatToKm, sameWindow, type PackWindow } from './packCoords'
import { cropSheet, decodeSheet, sheetRegion } from './regionSheet'
import { contextRivers } from './regionGround'
import { useRegionLod } from './useRegionLod'
import { reliefRange } from './regionRelief'
import { displayRelief, displayRivers } from './waterDisplay'
import { useElevationPreview } from './useElevationPreview'
import type { RiverHit } from './usePackBrowse'

export type Panel = 'source' | 'refine' | 'export' | 'layers' | 'probe' | 'info' | 'more' | 'repository' | ''
type Params = {
  world: string
  planet: string
  branch: string | null
  sampleReady: boolean
  kmPerPx?: number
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

export function useRegionDesk({ world, planet, branch, enabled, request, selection, frame, kmPerPx, sampleReady, change }: Params) {
  const { t } = useTranslation('map')
  const [panel, show] = useState<Panel>('')
  const [view, move] = useState(selection)
  const [original] = useState(selection)
  const [pick, highlight] = useState<WindowEntry>()
  const [shade, setShade] = useState(true)
  const [water, setWater] = useState(true)
  const [bounds, setBounds] = useState(false)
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
  const context = useRegionLod({
    world, planet, branch, parent, radius,
    entry: sampleReady && sheet.data?.ground && cut ? current : undefined,
  }, frame, view, kmPerPx, !!sheet.data?.lod)
  const scale = useMemo(() => relief && reliefRange(relief.raster.values), [relief])
  const terrain = useMemo(() => {
    if (!sampleReady || !relief || !context.ground || !scale) return
    const { low, range } = scale
    const slopeScale = Math.max(relief.raster.width, 4 * range) / (1000 * frame.extentKmX)
    return { ground: context.ground, low, range, slopeScale }
  }, [sampleReady, relief, scale, context.ground, frame.extentKmX])
  const rivers = useMemo(() => cut && displayRivers(cut), [cut])
  const chartRivers = useMemo(
    () => cut && terrain && contextRivers(terrain.ground, cut.frame, cut.spacing),
    [cut, terrain],
  )
  // When the cut is small on screen, use one continuous land surface under
  // the registered lakes, coastline and contours, with no rectangle of local colour.
  const overlayOnly = !!(terrain && !editing && kmPerPx && Math.max(frame.extentKmX, frame.extentKmY) < 512 * kmPerPx)
  const style = useMemo(() => ({
    shade, contours, water: relief?.mask, waterAt: relief?.waterAt, overlayOnly,
  }), [shade, contours, relief, overlayOnly])
  const image = useElevationPreview(relief?.raster ?? null, -1, 1, cut?.sea ?? 0, false, cut, style)
  const picture = cut && image?.tag === cut ? (context.reduced ? { ...image, opacity: 0 } : image) : null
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
  const quality = t(waterQualityKey(current?.water_mode))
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
    scale,
    terrain,
    contextFailed: !!cut && context.failed,
    contextLoading: !!cut && context.pending,
    retryContext: context.retry,
    reduced: context.reduced,
    rivers,
    chartRivers,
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
