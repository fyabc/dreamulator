/**
 * PackMap — Leaflet CRS.Simple viewer for a region pack.
 *
 * The map's coordinate frame is the pack window's centre-origin kilometres
 * (Leaflet "lat" = y north, "lng" = x east — north ends up at the top for
 * free, matching the PNGs' row 0 = north registration).  The base is the
 * server-rendered topo composite (terrain + lake/sea fills, full-bleed and
 * exactly registered); rivers are drawn as VECTOR polylines grouped into
 * (√-law width class × regime) multipolylines on a canvas renderer — the
 * same symbol semantics as the printed sheet (screen-pixel stroke widths,
 * non-perennial dashes), visible at every zoom and never darkening the
 * underlay the way stacked raster masks would.  Default Leaflet marker
 * icons are avoided (they break under Vite bundling) — labels and the
 * click pin use divIcons and a circleMarker instead.
 */

import { useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import RegionLoading from './RegionLoading'
import AtlasIcon from '../../components/AtlasIcon'
import type { LonLat } from '../map/utils/mapCoords'
import type { RepositoryTile } from '../../td-core/tdWindow'
import { kmToLonLat, lonLatToKm, pictureBounds, regionContextWindow, regionFrameZooms, sameWindow, type PackWindow } from './packCoords'
import { encodeRegionWindow, type RegionWindow } from '../map/regionWindow'
import { createSelectionFrame, describeSelection, editedWindow } from './regionSelectionFrame'
import { GLIDE_MS, glidedView, viewInFrame, type RegionView } from './regionViewGlide'
import { visibleRepositoryGrid } from './regionRepositoryGrid'
import { minTerrainSpanKm } from './terrainTiles'
import type { RiverData } from './types'
import type { RegionContext } from './useRegionContext'
import type { SettlementDocument, SettlementFunction, SettlementTier } from '../../api/settlements'
import { settlementDisplayTier, settlementDisplayName } from '../../api/settlements'
import {
  settlementMarkerColor, settlementMarkerRadius, settlementMarkerSvgPoints, settlementMatchesFunction,
  settlementTierRank,
} from '../map/settlementLayer'
import { createOvershootDetector, MAX_REGION_SPAN_KM } from '../map/crossScaleZoom'
import CrossScaleZoomHint from '../../components/map/CrossScaleZoomHint'

import { usePackBrowse, useRiverPick, type Browse } from './usePackBrowse'

interface PackMapProps {
  browse?: Browse
  window: PackWindow
  /**
   * Base image URL, or null while loading. `window` is where the picture is
   * registered when it is not a picture of the current selection: one kept
   * from the previous selection while the new one is being sampled.
   */
  base: { url: string; opacity?: number; pixelated?: boolean; window?: PackWindow } | null
  context?: RegionContext | null
  /** When provided, the framing control moves to the caller (status bar); the
   *  action name is reported only when it changes, and reframe() is imperative. */
  onFrameAction?: (action: FrameAction | null) => void
  controlRef?: MutableRefObject<PackMapControl | null>
  loading?: boolean
  initialLoading?: ReactNode
  rivers: RiverData | null
  riverOpacity?: number
  graticuleOpacity: number
  tileCoverage?: {
    boxes: Array<{ corners: LonLat[]; color: string }>
    grid: { rendered: RepositoryTile[]; coarseKm: number; color: string }
    gridOpacity: number
    tintOpacity: number
  }
  pin: LonLat | null
  onHover: (ll: LonLat | null) => void
  onLockPoint: (ll: LonLat) => void
  /** Fired when the user deliberately scrolls out past minZoom to return to the global map. */
  onZoomOutPastMin?: () => void
  /** Continued wheel-in at max zoom crosses into the explorer view. */
  onZoomInPastMax?: () => void
  /** Reports the ground scale (kilometres per CSS pixel) for the status bar's scale bar. */
  onScaleChange?: (kmPerPx: number) => void
  /** Restore the default framing (centre and zoom of the window). */
  viewResetRevision?: number
  /**
   * Lets the user move and resize the selection on the map: drag its border
   * to move it, drag a corner to change its width. Needs the surround, which
   * shows where the selection can go.
   */
  onSelectionChange?: (next: RegionWindow) => void
  /**
   * Withdraws the handles for the time a refinement runs: it computes on the
   * selection it was started for.
   */
  selectionLocked?: boolean
  /** Derived settlements for this world+branch (G4 phase 1A). */
  settlements?: SettlementDocument | null
  settlementOpacity?: number
  settlementMinTier?: SettlementTier
  settlementFunctions?: readonly SettlementFunction[] | null
  settlementLabels?: boolean
}

/** Time a new picture takes to fade in over the one it replaces. */
const CROSSFADE_MS = 180

const GRATICULE_INK = '#8c7355'
const RIVER_INK = '#2c5c82'

/** Stroke width px: w = 0.5 + 1.5·√(f/f_max), quantised to 0.5 px steps. */
function riverWeight(flow: number, flowMax: number): number {
  const t = flowMax > 0 ? Math.sqrt(Math.max(flow, 0) / flowMax) : 0
  return Math.max(0.5, Math.round((0.5 + 1.5 * t) * 2) / 2)
}

/** Non-perennial dash (px) — the carto pattern scaled for the screen. */
const RIVER_DASH = '8 1.6 1.2 1.6 1.2 1.6'

const canTouch = () => globalThis.matchMedia?.('(pointer:coarse)').matches

function boundsOf(w: PackWindow): L.LatLngBounds {
  return L.latLngBounds(
    [-w.extentKmY / 2, -w.extentKmX / 2],
    [w.extentKmY / 2, w.extentKmX / 2],
  )
}

/** Where a picture cut for another selection lies in the frame of the current one. */
function keptBounds(picture: PackWindow, frame: PackWindow): L.LatLngBounds {
  const [[south, west], [north, east]] = pictureBounds(picture, frame)
  return L.latLngBounds([south, west], [north, east])
}

const LABEL_STYLE =
  'font: 10px/1.4 ui-monospace, monospace; color: #8c7355; background: rgba(248,244,233,0.75);' +
  'padding: 0 3px; border-radius: 2px; white-space: nowrap;'

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char] ?? char))
}

function labelIcon(text: string, anchor: [number, number]): L.DivIcon {
  return L.divIcon({
    className: '',
    html: `<span style="${LABEL_STYLE}">${text}</span>`,
    iconSize: [34, 14],
    iconAnchor: anchor,
  })
}

export type FrameAction = 'fit' | 'fill' | 'context'
export interface PackMapControl {
  reframe: () => void
}

export default function PackMap({
  browse,
  window,
  base,
  context,
  onFrameAction,
  controlRef,
  loading,
  initialLoading,
  rivers: probeRivers,
  riverOpacity = 1,
  graticuleOpacity,
  tileCoverage,
  pin,
  onHover,
  onLockPoint,
  onZoomOutPastMin,
  onZoomInPastMax,
  onScaleChange,
  viewResetRevision = 0,
  onSelectionChange,
  selectionLocked = false,
  settlements = null,
  settlementOpacity = 1,
  settlementMinTier = 'town',
  settlementFunctions = null,
  settlementLabels = false,
}: PackMapProps) {
  const { t } = useTranslation('map')
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const rendererRef = useRef<L.Canvas | null>(null)
  const riversRef = useRef<L.LayerGroup | null>(null)
  const settlementsRef = useRef<L.LayerGroup | null>(null)
  const graticuleRef = useRef<L.LayerGroup | null>(null)
  const pinRef = useRef<L.CircleMarker | null>(null)
  const baseLayerRef = useRef<{ overlay: L.ImageOverlay; key: string; frame: PackWindow } | null>(null)
  const contextLayerRef = useRef<{ overlay: L.ImageOverlay; key: string } | null>(null)
  const framingRef = useRef<{ window: PackWindow; mode: 'default' | 'fit' | 'custom' } | null>(null)
  /** Where the map stood before the selection changed, in that selection's frame. */
  const previousView = useRef<(RegionView & { window: PackWindow }) | null>(null)
  const stopGlide = useRef<(() => void) | null>(null)
  // A reader who asked the system to reduce motion gets the new frame at once.
  const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
  const changeFrame = useRef<((showFullArea: boolean) => void) | null>(null)
  const hoverRef = useRef(onHover)
  const lockRef = useRef(onLockPoint)
  const zoomOutPastMinRef = useRef(onZoomOutPastMin)
  const zoomOutOvershootRef = useRef(createOvershootDetector())
  const [atMinZoom, setAtMinZoom] = useState(false)
  const [zoomOutProgress, setZoomOutProgress] = useState(0)
  const zoomOutDecayTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null)
  const zoomInPastMaxRef = useRef(onZoomInPastMax)
  const zoomInOvershootRef = useRef(createOvershootDetector())
  const [atMaxZoom, setAtMaxZoom] = useState(false)
  const [zoomInProgress, setZoomInProgress] = useState(0)
  const zoomInDecayTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null)
  hoverRef.current = onHover
  lockRef.current = onLockPoint
  zoomOutPastMinRef.current = onZoomOutPastMin
  zoomInPastMaxRef.current = onZoomInPastMax
  const scaleChangeRef = useRef(onScaleChange)
  scaleChangeRef.current = onScaleChange
  const appliedResetRevision = useRef(0)

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      const map = mapRef.current
      if (!map) return
      const isAtMax = map.getZoom() >= map.getMaxZoom() - 1e-3
      setAtMaxZoom(isAtMax)
      if (event.deltaY < 0 && isAtMax && zoomInPastMaxRef.current) {
        const step = zoomInOvershootRef.current.push(Math.abs(event.deltaY))
        setZoomInProgress(step.progress)
        if (zoomInDecayTimerRef.current) globalThis.clearTimeout(zoomInDecayTimerRef.current)
        if (step.triggered) {
          zoomInPastMaxRef.current()
          setZoomInProgress(0)
        } else {
          zoomInDecayTimerRef.current = globalThis.setTimeout(() => setZoomInProgress(0), 650)
        }
        return
      }
      zoomInOvershootRef.current.reset()
      setZoomInProgress(0)
      if (!zoomOutPastMinRef.current) return
      const isAtMin = map.getZoom() <= map.getMinZoom() + 1e-3
      setAtMinZoom(isAtMin)
      if (event.deltaY > 0 && isAtMin) {
        const step = zoomOutOvershootRef.current.push(event.deltaY)
        setZoomOutProgress(step.progress)
        if (zoomOutDecayTimerRef.current) globalThis.clearTimeout(zoomOutDecayTimerRef.current)
        if (step.triggered) {
          zoomOutPastMinRef.current()
          setZoomOutProgress(0)
        } else {
          zoomOutDecayTimerRef.current = globalThis.setTimeout(() => setZoomOutProgress(0), 650)
        }
        return
      }
      zoomOutOvershootRef.current.reset()
      setZoomOutProgress(0)
    }
    element.addEventListener('wheel', onWheel, { passive: true })
    return () => {
      element.removeEventListener('wheel', onWheel)
      if (zoomOutDecayTimerRef.current) globalThis.clearTimeout(zoomOutDecayTimerRef.current)
      if (zoomInDecayTimerRef.current) globalThis.clearTimeout(zoomInDecayTimerRef.current)
    }
  }, [])
  // Only a successfully loaded Leaflet image counts as a visible base.
  const [painted, setPainted] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const url = base?.url
  const registered = base?.window ?? window
  const opacity = base?.opacity ?? 1
  const pixelated = base?.pixelated
  const pending = loading || (!!url && painted !== url)
  const [fullArea, setFullArea] = useState(false)

  const browsing = !!browse
  // Init once (survives StrictMode double-mount via the cleanup).
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return
    mapRef.current = L.map(containerRef.current, {
      crs: L.CRS.Simple,
      attributionControl: false,
      zoomControl: false,
      doubleClickZoom: false,
      maxZoom: 6,
      maxBoundsViscosity: 1,
      zoomSnap: 0,
      zoomDelta: 0.5,
      preferCanvas: true,
      ...(browsing && { inertiaMaxSpeed: 800, inertiaDeceleration: 4000 }),
    })
    mapRef.current.createPane('region-context').style.zIndex = '200'
    mapRef.current.createPane('region-boundary').style.zIndex = '410'
    mapRef.current.createPane('region-settlements').style.zIndex = '415'
    const grid = mapRef.current.createPane('region-graticule')
    grid.style.zIndex = '405'
    grid.style.pointerEvents = 'none'
    const cov = mapRef.current.createPane('region-coverage')
    cov.style.zIndex = '406'
    cov.style.pointerEvents = 'none'
    return () => {
      mapRef.current?.remove()
      mapRef.current = null
      rendererRef.current = null
      baseLayerRef.current = null
      contextLayerRef.current = null
      riversRef.current = null
      settlementsRef.current = null
      graticuleRef.current = null
      pinRef.current = null
    }
  }, [browsing])

  const editing = browse?.editing ?? true
  // Pointer events — rebound whenever the window (pack) changes so the
  // km → degrees conversion always uses the current geometry.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const bounds = boundsOf(window)
    const container = map.getContainer()
    let frame = 0
    let pending: L.Point | null = null
    let touch = false
    const point = (latlng: L.LatLng) => browsing || bounds.contains(latlng) ? kmToLonLat(latlng.lng, latlng.lat, window) : null
    const refresh = () => {
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0
        hoverRef.current(pending ? point(map.containerPointToLatLng(pending)) : null)
      })
    }
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      pending = event.target instanceof Element && event.target.closest('.leaflet-control') ? null : map.mouseEventToContainerPoint(event)
      if (!event.buttons) refresh()
    }
    if (browsing) map.on('moveend', refresh)
    const lock = (event: L.LeafletMouseEvent) => {
      const location = point(event.latlng)
      if (location) lockRef.current(location)
    }
    const pointerDown = (event: PointerEvent) => { touch = event.pointerType === 'touch' || event.pointerType === 'pen' }
    const click = (event: L.LeafletMouseEvent) => { if (!browsing && touch) lock(event) }
    const leave = () => {
      pending = null
      cancelAnimationFrame(frame)
      frame = 0
      hoverRef.current(null)
    }
    container.addEventListener('pointerdown', pointerDown)
    container.addEventListener('pointermove', move, true)
    container.addEventListener('pointerleave', leave)
    map.on('click', click)
    if (!browsing) map.on('dblclick', lock)
    return () => {
      cancelAnimationFrame(frame)
      if (browsing) map.off('moveend', refresh)
      container.removeEventListener('pointerdown', pointerDown)
      container.removeEventListener('pointermove', move, true)
      container.removeEventListener('pointerleave', leave)
      map.off('click', click)
      map.off('dblclick', lock)
    }
  }, [window, browsing])

  // The surround is expected to cover three times the current selection,
  // whichever selection its picture was last sampled for. Its identity follows
  // the selection only, so that the framing does not rerun on every render.
  const hasSurround = browsing || context != null
  const contextWindow = useMemo(() => hasSurround ? regionContextWindow(window) : null, [hasSurround, window])
  const frameAction: FrameAction = contextWindow ? 'context' : fullArea ? 'fill' : 'fit'
  const hasBase = base !== null
  useEffect(() => {
    onFrameAction?.(hasBase ? frameAction : null)
  }, [hasBase, frameAction, onFrameAction])
  if (controlRef) controlRef.current = { reframe: () => changeFrame.current?.(frameAction === 'fit') }
  useEffect(() => {
    const map = mapRef.current
    const container = containerRef.current
    if (!map || !container) return
    const bounds = boundsOf(window)
    // A changed selection glides in from where the map stood: in the new
    // frame that place is exactly where the dragged frame was released.
    const previous = previousView.current
    let from = previous && contextWindow && !sameWindow(previous.window, window)
      ? viewInFrame(previous, window) : null
    if (framingRef.current?.window !== window || browsing && editing) framingRef.current = { window, mode: 'default' }
    const framing = framingRef.current
    let applyingFrame = false
    const useCustomFrame = () => {
      if (applyingFrame) return
      framing.mode = 'custom'
      stopGlide.current?.()
    }
    // Ground scale of the map: one map unit is one kilometre (CRS.Simple), so
    // the kilometres per CSS pixel follow directly from the window's pixel width.
    const reportScale = () => {
      const pixels = window.extentKmX * 2 ** map.getZoom()
      if (pixels > 0) scaleChangeRef.current?.(window.extentKmX / pixels)
    }
    const glide = (start: RegionView, target: RegionView, minZoom: number) => {
      if (reducedMotion || (Math.abs(start.x - target.x) < 0.5 && Math.abs(start.y - target.y) < 0.5 && start.zoom === target.zoom)) return
      // The start can lie outside the new limits: the previous selection may be
      // far away, or seen at another scale.
      map.setMaxBounds(undefined)
      map.setMinZoom(Math.min(minZoom, start.zoom))
      applyingFrame = true
      let animation = 0
      const startedAt = performance.now()
      const finish = () => {
        cancelAnimationFrame(animation)
        stopGlide.current = null
        applyingFrame = false
        if (!browsing) map.setMaxBounds(contextWindow ? boundsOf(contextWindow) : bounds)
        map.setMinZoom(minZoom)
        reportScale()
      }
      const step = (now: number) => {
        const view = glidedView(start, target, (now - startedAt) / GLIDE_MS)
        map.setView([view.y, view.x] as L.LatLngExpression, view.zoom, { animate: false })
        if ((now - startedAt) < GLIDE_MS) animation = requestAnimationFrame(step)
        else finish()
      }
      stopGlide.current = finish
      animation = requestAnimationFrame(step)
    }
    const applyFrame = () => {
      const { clientWidth, clientHeight } = container
      if (!clientWidth || !clientHeight) return
      const zooms = regionFrameZooms(window, clientWidth, clientHeight)
      const contextZoom = browsing && !editing ? zooms.fill + .04 : contextWindow ? zooms.fit - 0.5 : zooms.fill
      const minZoom = browsing ? Math.log2(Math.min(clientWidth,clientHeight)/Math.min(window.radiusKm*2,6000)) : contextWindow
        ? Math.min(contextZoom, regionFrameZooms(contextWindow, clientWidth, clientHeight).fill) : zooms.fit
      applyingFrame = true
      map.invalidateSize({ animate: false })
      map.setMaxZoom(Math.max(6, Math.ceil(zooms.fill) + 2))
      map.setMinZoom(minZoom)
      if (framing.mode !== 'custom') {
        const target = { x: 0, y: 0, zoom: framing.mode === 'fit' ? zooms.fit : contextZoom }
        if (from) {
          map.setView([from.y, from.x] as L.LatLngExpression, from.zoom, { animate: false })
          glide(from, target, minZoom)
        } else map.setView(bounds.getCenter(), target.zoom, { animate: false })
      }
      // Only the framing right after the selection changed glides; a later one,
      // as after a resize, rests on the new frame at once.
      from = null
      applyingFrame = false
      reportScale()
    }
    if (!browsing) map.setMaxBounds(contextWindow ? boundsOf(contextWindow) : bounds)
    applyFrame()
    changeFrame.current = (showFullArea) => {
      framing.mode = showFullArea ? 'fit' : 'default'
      applyFrame()
      setFullArea(showFullArea)
    }
    setFullArea(framing.mode === 'fit')
    map.on('dragstart zoomstart', useCustomFrame)
    map.on('zoomend', reportScale)
    // Observing reports the current size once; only a real change reframes, so
    // that a glide that has just started is not cut short.
    let size = `${container.clientWidth}×${container.clientHeight}`
    const resize = new ResizeObserver(() => {
      const next = `${container.clientWidth}×${container.clientHeight}`
      if (next === size) return
      size = next
      applyFrame()
    })
    resize.observe(container)
    return () => {
      stopGlide.current?.()
      map.off('dragstart zoomstart', useCustomFrame)
      map.off('zoomend', reportScale)
      resize.disconnect()
      changeFrame.current = null
      try {
        const centre = map.getCenter()
        previousView.current = { x: centre.lng, y: centre.lat, zoom: map.getZoom(), window }
      } catch {
        // The map is already gone when the whole view unmounts.
      }
    }
  }, [window, contextWindow, browsing, editing])
  usePackBrowse(mapRef, window, browse)
  useRiverPick(mapRef, window, browse?.reduced ? null : probeRivers, browse, onLockPoint)
  const rivers = probeRivers && (browse?.chartRivers ?? (browse?.reduced ? null : probeRivers))

  // Reset button: back to the default centre and zoom, like a fresh load.
  useEffect(() => {
    if (viewResetRevision === appliedResetRevision.current) return
    appliedResetRevision.current = viewResetRevision
    changeFrame.current?.(false)
  }, [viewResetRevision])

  // Surround picture. A picture kept from the previous selection stays where
  // it is on the ground until the new one has loaded.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const shown = contextLayerRef.current
    if (!context || browsing) {
      shown?.overlay.remove()
      contextLayerRef.current = null
      return
    }
    const bounds = sameWindow(context.window, window) ? boundsOf(context.window) : keptBounds(context.window, window)
    if (shown?.key === context.url) {
      shown.overlay.setBounds(bounds)
      return
    }
    const overlay = L.imageOverlay(context.url, bounds, { pane: 'region-context', interactive: false, zIndex: 0 })
    overlay.on('load', () => { shown?.overlay.remove() })
    overlay.on('error', () => { overlay.remove(); if (contextLayerRef.current?.overlay === overlay) contextLayerRef.current = null })
    contextLayerRef.current = { overlay, key: context.url }
    overlay.addTo(map)
  }, [context, window, browsing])

  // The selection's dashed boundary always follows the current selection.
  useEffect(() => {
    const map = mapRef.current
    if (!map || (!browsing && !context) || !editing || (browsing && canTouch())) return
    const bounds = boundsOf(window)
    const group = L.layerGroup([
      L.rectangle(bounds, { pane: 'region-boundary', color: '#071521', weight: 3, fill: false, interactive: false }),
      L.rectangle(bounds, { pane: 'region-boundary', color: '#e2f5ff', weight: 1.5, dashArray: '6 5', fill: false, interactive: false }),
    ]).addTo(map)
    return () => { group.remove() }
  }, [context, window, editing])

  // Selection frame: its border moves the selection, its corners resize it.
  // While a refinement runs the frame is withdrawn; the boundary stays drawn.
  const canEdit = !!onSelectionChange
  const selectionChange = useRef(onSelectionChange)
  selectionChange.current = onSelectionChange
  useEffect(() => {
    const map = mapRef.current
    if (!map || (!browsing && !context) || !canEdit || selectionLocked) return
    if (browsing && canTouch()) {
      // The map moves underneath the touch frame. Commit only on a deliberate gesture.
      const box = L.DomUtil.create('div', 'rd-touch-box', map.getContainer())
      const resize = () => {
        const size = map.getSize()
        const zoom = regionFrameZooms(window, size.x, size.y).fit - .5
        box.style.width = window.extentKmX * 2 ** zoom + 'px'
        box.style.height = window.extentKmY * 2 ** zoom + 'px'
      }
      resize()
      let user = false
      const touched = () => { user = true }
      const apply = () => {
        if (!user) return
        user = false
        const p = map.getCenter()
        const next = kmToLonLat(p.lng,p.lat,window)
        const k = 2 ** -map.getZoom()
        const spanKm = parseFloat(box.style.width) * k
        const spanKmY = parseFloat(box.style.height) * k
        if (Math.min(spanKm,spanKmY)<.1 || Math.max(spanKm,spanKmY)>=Math.PI*window.radiusKm) return
        selectionChange.current?.({...next,spanKm,spanKmY})
      }
      const node = map.getContainer()
      node.addEventListener('touchmove', touched, { passive:true })
      map.on('moveend',apply).on('resize',resize)
      return () => {
        node.removeEventListener('touchmove',touched)
        map.off('moveend',apply).off('resize',resize)
        box.remove()
      }
    }
    const frame = createSelectionFrame({
      map, spanKm: window.extentKmX, spanKmY: window.extentKmY, minSpanKm: browsing ? .1 : minTerrainSpanKm, maxSpanKm: MAX_REGION_SPAN_KM,
      moveTitle: t('packs.frame.move'), resizeTitle: t('packs.frame.resize'),
      describe: (edit) => describeSelection(edit, window),
      onChange: (edit) => {
        const next = editedWindow(edit, window)
        const current: RegionWindow = { lat: window.centerLat, lon: window.centerLon, spanKm: window.extentKmX,
          ...(window.extentKmY !== window.extentKmX ? { spanKmY: window.extentKmY } : {}) }
        if (encodeRegionWindow(next) !== encodeRegionWindow(current)) selectionChange.current?.(next)
      },
    })
    return () => frame.remove()
  }, [window, context, canEdit, selectionLocked, t, browsing])

  // Keep the last good image at its geographic position until the replacement
  // has decoded. A superseded request must never remove a more recent layer.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const bounds = (frame: PackWindow) => sameWindow(frame, window) ? boundsOf(frame) : keptBounds(frame, window)
    const shown = baseLayerRef.current
    if (!url && !loading) {
      shown?.overlay.remove()
      baseLayerRef.current = null
      setPainted(null)
      setFailed(null)
      return
    }
    if (shown) shown.overlay.setBounds(bounds(shown.frame))
    if (!url) return
    if (shown?.key === url) {
      shown.overlay.setOpacity(opacity)
      return
    }
    setFailed(null)
    const overlay = L.imageOverlay(url, bounds(registered), {
      opacity: 0,
      className: pixelated ? 'atlas-region-field' : undefined,
    })
    overlay.setZIndex(-1)
    const onLoad = () => {
      const element = overlay.getElement()
      if (shown && !reducedMotion && element) element.style.transition = `opacity ${CROSSFADE_MS}ms ease`
      overlay.setOpacity(opacity)
      baseLayerRef.current = { overlay, key: url, frame: registered }
      setPainted(url)
      if (shown && !reducedMotion) {
        globalThis.setTimeout(() => {
          element?.style.removeProperty('transition')
          shown.overlay.remove()
        }, CROSSFADE_MS + 80)
      } else shown?.overlay.remove()
    }
    const onError = () => {
      overlay.remove()
      setFailed(url)
    }
    overlay.on('load', onLoad).on('error', onError).addTo(map)
    return () => {
      overlay.off('load', onLoad).off('error', onError)
      if (baseLayerRef.current?.overlay !== overlay) overlay.remove()
    }
  }, [url, registered, window, loading, opacity, pixelated, reducedMotion, retry])

  // Vector rivers — one multipolyline per (width class × regime).
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (riversRef.current) {
      map.removeLayer(riversRef.current)
      riversRef.current = null
    }
    if (!rivers || rivers.segs.length === 0) return
    if (!rendererRef.current) {
      rendererRef.current = L.canvas({ padding: 0.3 })
    }
    const groups = new Map<string, L.LatLngExpression[][]>()
    rivers.segs.forEach((seg, i) => {
      const regime = riverRegime(rivers, i)
      const weight = riverWeight(rivers.flows[i] ?? 0, rivers.flowMax)
      const key = `${weight}:${regime}`
      const entry = groups.get(key) ?? []
      entry.push(seg as L.LatLngExpression[])
      groups.set(key, entry)
    })
    const group = L.layerGroup()
    for (const [key, lines] of groups) {
      const [weight, regime] = key.split(':')
      group.addLayer(
        L.polyline(lines, {
          weight: Number(weight) + (browsing ? 1.6 : 0),
          color: browsing ? '#1689c5' : RIVER_INK,
          opacity: 0.92 * riverOpacity,
          dashArray: regime === '1' ? RIVER_DASH : undefined,
          renderer: rendererRef.current ?? undefined,
          interactive: false,
        }),
      )
    }
    riversRef.current = group
    group.addTo(map)
  }, [rivers, riverOpacity, window, browsing])

  // Derived settlements — markers pinned to the same km frame as the picture.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (settlementsRef.current) {
      map.removeLayer(settlementsRef.current)
      settlementsRef.current = null
    }
    if (!settlements || settlements.settlements.length === 0 || settlementOpacity <= 0) return
    const group = L.layerGroup()
    const halfX = window.extentKmX / 2 + 8
    const halfY = window.extentKmY / 2 + 8
    const minRank = settlementTierRank(settlementMinTier)
    for (const record of settlements.settlements) {
      if (settlementTierRank(record.tier) < minRank) continue
      if (!settlementMatchesFunction(record, settlementFunctions)) continue
      const km = lonLatToKm({ lon: record.lon, lat: record.lat }, window)
      if (Math.abs(km.x) > halfX || Math.abs(km.y) > halfY) continue
      const title = document.createElement('div')
      title.className = 'text-[11px] font-medium text-gray-100'
      title.textContent = settlementDisplayName(record, tier => t(`settlement.tierLabel.${tier}`))
      const meta = document.createElement('div')
      meta.className = 'text-[10px] text-gray-400'
      meta.textContent = `${t(`settlement.tierLabel.${settlementDisplayTier(record.tier)}`)} · ${record.population.toLocaleString()} · ${t(`settlement.functionLabel.${record.primary_function}`)}`
      const tooltip = document.createElement('div')
      tooltip.append(title, meta)
      const popup = document.createElement('div')
      popup.className = 'space-y-1 text-xs'
      const heading = document.createElement('div')
      heading.className = 'font-semibold text-gray-900'
      heading.textContent = settlementDisplayName(record, tier => t(`settlement.tierLabel.${tier}`))
      const detail = document.createElement('div')
      detail.textContent = `${t(`settlement.tierLabel.${settlementDisplayTier(record.tier)}`)} · ${record.population.toLocaleString()} · ${t(`settlement.functionLabel.${record.primary_function}`)}`
      const water = document.createElement('div')
      water.textContent = `${t('settlement.waterKind')}: ${t(`settlement.waterKindValue.${record.water_source.kind}`)} (${t(`settlement.waterBasisValue.${record.water_source.basis}`)})`
      const precision = document.createElement('div')
      precision.textContent = `${t('settlement.sitePrecision')}: ${t(`settlement.precision.${record.site.precision}`)}`
      const lines = [heading, detail, water]
      if (record.water_source.distance_km != null) {
        const distance = document.createElement('div')
        distance.textContent = `${t('settlement.waterDistance')}: ${record.water_source.distance_km.toFixed(3)} km`
        lines.push(distance)
      }
      const cell = document.createElement('div')
      cell.textContent = `${t('settlement.cell')}: ${record.cell_id}`
      lines.push(precision, cell)
      popup.append(...lines)
      const markerRadius = settlementMarkerRadius(record.tier) + 1
      const iconSize = Math.ceil((markerRadius + 5) * 2)
      const half = iconSize / 2
      const color = settlementMarkerColor(record)
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${iconSize}" height="${iconSize}" viewBox="0 0 ${iconSize} ${iconSize}">`
        + `<polygon points="${settlementMarkerSvgPoints(record.tier, half, half, markerRadius + 1.4)}" fill="rgba(7,11,18,0.85)" stroke="rgba(7,11,18,0.85)" stroke-width="1" stroke-linejoin="round"/>`
        + `<polygon points="${settlementMarkerSvgPoints(record.tier, half, half, markerRadius)}" fill="${color}" stroke="rgba(7,11,18,0.9)" stroke-width="0.7" stroke-linejoin="round"/>`
        + '</svg>'
      const label = settlementLabels
        ? `<span style="position:absolute;left:100%;top:50%;transform:translateY(-50%);margin-left:2px;font:10px/1.2 system-ui,sans-serif;color:#f3f4f6;text-shadow:0 1px 2px rgba(0,0,0,0.95),0 0 3px rgba(0,0,0,0.9);white-space:nowrap;pointer-events:none">${escapeHtml(settlementDisplayName(record, tier => t(`settlement.tierLabel.${tier}`)))}</span>`
        : ''
      const marker = L.marker([km.y, km.x], {
        pane: 'region-settlements',
        interactive: true,
        icon: L.divIcon({
          className: 'dreamulator-settlement-marker',
          html: `<div style="position:relative;width:${iconSize}px;height:${iconSize}px;">${svg}${label}</div>`,
          iconSize: [iconSize, iconSize],
          iconAnchor: [half, half],
        }),
      })
      marker.setOpacity(settlementOpacity)
      marker.bindTooltip(tooltip, { direction: 'top', offset: [0, -markerRadius - 2], opacity: 0.95 })
      marker.bindPopup(popup, { closeButton: true, autoPan: true })
      marker.on('click', (event) => {
        L.DomEvent.stopPropagation(event as unknown as Event)
      })
      group.addLayer(marker)
    }
    settlementsRef.current = group
    group.addTo(map)
  }, [settlements, settlementOpacity, settlementMinTier, settlementFunctions, settlementLabels, window, t])

const GRATICULE_STEPS_DEG = [10, 5, 2, 1, 0.5, 0.2, 0.1, 0.05] as const

function pickGraticuleStep(spanDeg: number): number {
  const target = spanDeg / 4.5
  for (const step of GRATICULE_STEPS_DEG) {
    if (step <= target) return step
  }
  return GRATICULE_STEPS_DEG[GRATICULE_STEPS_DEG.length - 1]
}

function formatAdaptiveDegree(value: number, latitude: boolean, step: number): string {
  const hemi = latitude ? (value >= 0 ? 'N' : 'S') : (value >= 0 ? 'E' : 'W')
  const abs = Math.abs(value)
  if (abs < 1e-6) return '0°'
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : 2
  const text = decimals === 0 ? String(Math.round(abs)) : abs.toFixed(decimals).replace(/\.0+$/, '')
  return `${text}°${hemi}`
}

function clipSegmentToRect(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): [{ x: number; y: number }, { x: number; y: number }] | null {
  let t0 = 0
  let t1 = 1
  const dx = p1.x - p0.x
  const dy = p1.y - p0.y
  const checks: Array<[number, number]> = [
    [-dx, p0.x - minX],
    [dx, maxX - p0.x],
    [-dy, p0.y - minY],
    [dy, maxY - p0.y],
  ]
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return null
    } else {
      const r = q / p
      if (p < 0) {
        if (r > t1) return null
        if (r > t0) t0 = r
      } else {
        if (r < t0) return null
        if (r < t1) t1 = r
      }
    }
  }
  return [
    { x: p0.x + t0 * dx, y: p0.y + t0 * dy },
    { x: p0.x + t1 * dx, y: p0.y + t1 * dy },
  ]
}

  useEffect(() => {
    const map = mapRef.current
    if (!map) return

    const rebuild = () => {
      if (graticuleRef.current) {
        map.removeLayer(graticuleRef.current)
        graticuleRef.current = null
      }
      if (graticuleOpacity <= 0) return
      const b = map.getBounds()
      const minX = b.getWest()
      const maxX = b.getEast()
      const minY = b.getSouth()
      const maxY = b.getNorth()
      if (!(maxX > minX && maxY > minY)) return

      // Sample viewport perimeter to find visible lat/lon range
      let latMin = 90
      let latMax = -90
      const lons: number[] = []
      const samples = 8
      for (let i = 0; i <= samples; i++) {
        const f = i / samples
        const pts = [
          kmToLonLat(minX + f * (maxX - minX), minY, window),
          kmToLonLat(minX + f * (maxX - minX), maxY, window),
          kmToLonLat(minX, minY + f * (maxY - minY), window),
          kmToLonLat(maxX, minY + f * (maxY - minY), window),
        ]
        for (const pt of pts) {
          if (!pt) continue
          latMin = Math.min(latMin, pt.lat)
          latMax = Math.max(latMax, pt.lat)
          lons.push(pt.lon)
        }
      }
      if (latMax <= latMin || lons.length === 0) return

      // Unwrap longitudes relative to window center
      const refLon = window.centerLon
      const unwrapped = lons.map(l => refLon + ((((l - refLon + 180) % 360) + 360) % 360 - 180))
      const lonMin = Math.min(...unwrapped)
      const lonMax = Math.max(...unwrapped)

      const latStep = pickGraticuleStep(latMax - latMin)
      const lonStep = pickGraticuleStep(lonMax - lonMin)
      const group = L.layerGroup()
      const padX = (maxX - minX) * 0.015
      const padY = (maxY - minY) * 0.02

      // Latitude parallels — label pinned inside right viewport edge
      const latStart = Math.ceil(latMin / latStep) * latStep
      for (let lat = latStart; lat <= latMax + 1e-6; lat += latStep) {
        if (Math.abs(lat) >= 89.9) continue
        const pts: Array<{ x: number; y: number }> = []
        const nSeg = 24
        for (let k = 0; k <= nSeg; k++) {
          const lon = lonMin + (k / nSeg) * (lonMax - lonMin)
          const normLon = ((((lon + 180) % 360) + 360) % 360) - 180
          const km = lonLatToKm({ lon: normLon, lat }, window)
          if (km) pts.push(km)
        }
        let rightAnchor: { x: number; y: number } | null = null
        const clippedLines: L.LatLng[][] = []
        for (let k = 0; k + 1 < pts.length; k++) {
          const seg = clipSegmentToRect(pts[k], pts[k + 1], minX, maxX, minY, maxY)
          if (!seg) continue
          clippedLines.push([L.latLng(seg[0].y, seg[0].x), L.latLng(seg[1].y, seg[1].x)])
          for (const end of seg) {
            if (!rightAnchor || end.x > rightAnchor.x) rightAnchor = end
          }
        }
        if (clippedLines.length > 0) {
          group.addLayer(L.polyline(clippedLines, { pane: 'region-graticule', color: GRATICULE_INK, weight: 1, interactive: false }))
          if (rightAnchor) {
            const labelPos = L.latLng(rightAnchor.y, Math.min(rightAnchor.x, maxX - padX))
            group.addLayer(L.marker(labelPos, {
              pane: 'region-graticule',
              interactive: false,
              icon: labelIcon(formatAdaptiveDegree(lat, true, latStep), [36, 7]),
            }))
          }
        }
      }

      // Longitude meridians — label pinned inside top viewport edge
      const lonStart = Math.ceil(lonMin / lonStep) * lonStep
      for (let lon = lonStart; lon <= lonMax + 1e-6; lon += lonStep) {
        const normLon = ((((lon + 180) % 360) + 360) % 360) - 180
        const pts: Array<{ x: number; y: number }> = []
        const nSeg = 24
        for (let k = 0; k <= nSeg; k++) {
          const lat = latMin + (k / nSeg) * (latMax - latMin)
          const km = lonLatToKm({ lon: normLon, lat }, window)
          if (km) pts.push(km)
        }
        let topAnchor: { x: number; y: number } | null = null
        const clippedLines: L.LatLng[][] = []
        for (let k = 0; k + 1 < pts.length; k++) {
          const seg = clipSegmentToRect(pts[k], pts[k + 1], minX, maxX, minY, maxY)
          if (!seg) continue
          clippedLines.push([L.latLng(seg[0].y, seg[0].x), L.latLng(seg[1].y, seg[1].x)])
          for (const end of seg) {
            if (!topAnchor || end.y > topAnchor.y) topAnchor = end
          }
        }
        if (clippedLines.length > 0) {
          group.addLayer(L.polyline(clippedLines, { pane: 'region-graticule', color: GRATICULE_INK, weight: 1, interactive: false }))
          if (topAnchor) {
            const labelPos = L.latLng(Math.min(topAnchor.y, maxY - padY), topAnchor.x)
            group.addLayer(L.marker(labelPos, {
              pane: 'region-graticule',
              interactive: false,
              icon: labelIcon(formatAdaptiveDegree(normLon, false, lonStep), [18, 2]),
            }))
          }
        }
      }

      graticuleRef.current = group
      group.addTo(map)
    }

    rebuild()
    map.on('moveend zoomend', rebuild)
    return () => {
      map.off('moveend zoomend', rebuild)
    }
  }, [contextWindow, window, graticuleOpacity])

  useEffect(() => {
    const pane = mapRef.current?.getPane('region-graticule')
    if (pane) pane.style.opacity = String(graticuleOpacity)
  }, [graticuleOpacity])

  // Refinement tile grid & tier coverage tint.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !tileCoverage || (tileCoverage.gridOpacity <= 0 && tileCoverage.tintOpacity <= 0)) return
    const tint = L.layerGroup().addTo(map)
    const lines = L.layerGroup().addTo(map)
    if (tileCoverage.tintOpacity > 0) {
      for (const box of tileCoverage.boxes) {
        const corners = box.corners.map(point => lonLatToKm(point, window))
        if (corners.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) continue
        tint.addLayer(L.polygon(corners.map(({ x, y }) => L.latLng(y, x)), {
          pane: 'region-coverage', interactive: false, stroke: false,
          fillColor: box.color, fillOpacity: 0.2 * tileCoverage.tintOpacity,
        }))
      }
    }
    let drawnBounds: L.LatLngBounds | undefined
    const redrawGrid = () => {
      const viewport = map.getBounds()
      if (drawnBounds?.contains(viewport)) return
      drawnBounds = viewport.pad(0.25)
      lines.clearLayers()
      const { coarseKm, color, rendered } = tileCoverage.grid
      const edges = visibleRepositoryGrid(window, {
        west: drawnBounds.getWest(), east: drawnBounds.getEast(), south: drawnBounds.getSouth(), north: drawnBounds.getNorth(),
      }, coarseKm, rendered)
      for (const { from, to, solid } of edges) {
        const points = [from, to].map(point => lonLatToKm(point, window))
        if (points.some(({ x, y }) => !Number.isFinite(x) || !Number.isFinite(y))) continue
        lines.addLayer(L.polyline(points.map(({ x, y }) => L.latLng(y, x)), {
          pane: 'region-coverage', interactive: false, color, weight: 1.5,
          opacity: tileCoverage.gridOpacity, dashArray: solid ? undefined : '5 5',
        }))
      }
    }
    if (tileCoverage.gridOpacity > 0) {
      map.whenReady(redrawGrid)
      map.on('moveend resize', redrawGrid)
    }
    return () => {
      map.off('load moveend resize', redrawGrid)
      lines.remove()
      tint.remove()
    }
  }, [tileCoverage, window])

  // Locked point.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (pinRef.current) {
      map.removeLayer(pinRef.current)
      pinRef.current = null
    }
    if (pin) {
      const km = lonLatToKm(pin, window)
      pinRef.current = L.circleMarker([km.y, km.x], {
        radius: 6,
        color: '#22d3ee',
        weight: 2,
        fillColor: '#22d3ee',
        fillOpacity: 0.25,
        interactive: false,
      })
      pinRef.current.addTo(map)
    }
  }, [pin, window])

  return (
    <>
      <div ref={containerRef} className="absolute inset-0 cursor-crosshair !bg-space-bg" />
      {browsing && <div className="absolute right-3 top-3 z-[470] flex flex-col gap-1">
        <button type="button" className="atlas-tool-button !text-lg" aria-label={t('desk.in')} onClick={()=>mapRef.current?.zoomIn()}>+</button>
        <button type="button" className="atlas-tool-button !text-lg" aria-label={t('desk.out')} onClick={()=>mapRef.current?.zoomOut()}>−</button>
        <button type="button" className="atlas-tool-button" title={t('desk.home')} onClick={()=>changeFrame.current?.(false)}><AtlasIcon name="frame" className="size-4" /></button>
      </div>}
      {onZoomOutPastMin && atMinZoom && (
        <CrossScaleZoomHint
          label={t('viewer.transitionToGlobal')}
          progress={zoomOutProgress}
        />
      )}
      {onZoomInPastMax && atMaxZoom && (
        <CrossScaleZoomHint
          label={t('packs.transitionToExplore')}
          progress={zoomInProgress}
        />
      )}
      {base && !browsing && !onFrameAction && <button type="button" onClick={() => changeFrame.current?.(frameAction === 'fit')}
        className="atlas-tool-button absolute right-3 top-3 z-[500] min-h-11 text-xs lg:min-h-8"
        title={t(`packs.frame.${frameAction}Hint`)}>
        <AtlasIcon name="frame" className="size-4" /> {t(`packs.frame.${frameAction}`)}
      </button>}
      {context && !browsing && <div className="pointer-events-none absolute bottom-3 left-3 z-[500] flex max-w-[92%] items-center gap-2 rounded border border-space-border bg-space-bg/90 px-2 py-1 text-[11px] text-gray-200">
        <span aria-hidden="true" className="w-4 border-t-2 border-dashed border-gray-100" />
        {t(selectionLocked ? 'packs.frame.locked' : onSelectionChange ? 'packs.frame.editable'
          : context.currentReference ? 'packs.frame.currentReference' : 'packs.frame.contextReference')}
      </div>}
      {failed && failed === url ? (
        <div role="alert" className="absolute inset-x-3 top-3 z-[510] mx-auto flex w-fit flex-wrap items-center justify-center gap-2 rounded-lg border border-space-border bg-space-bar/95 px-3 py-2 text-sm text-space-warning">
          {t('packs.loading.failed')}
          <button type="button" className="atlas-tool-button" onClick={() => setRetry(n => n + 1)}>{t('packs.export.retry')}</button>
        </div>
      ) : pending && !painted ? initialLoading ?? <RegionLoading window={window} phase="drawing" />
        : pending && <div role="status" className="pointer-events-none absolute left-3 top-3 z-[500] inline-flex items-center gap-2 rounded-lg border border-space-border bg-space-bar/95 px-3 py-2 text-xs text-neon-cyan">
          <span aria-hidden="true" className="size-3 rounded-full border border-neon-cyan/25 border-t-neon-cyan motion-safe:animate-spin" />
          {t('packs.loadingBase')}
        </div>}
    </>
  )
}

/** Regime accessor — legacy packs without a regime channel read as perennial. */
function riverRegime(rivers: RiverData, i: number): number {
  return rivers.regimes[i] ?? 0
}
