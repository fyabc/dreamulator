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

import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import AtlasIcon from '../../components/AtlasIcon'
import type { LonLat } from '../map/utils/mapCoords'
import { kmToLonLat, lonLatToKm, pictureBounds, regionContextWindow, regionFrameZooms, sameWindow, type PackWindow } from './packCoords'
import { encodeRegionWindow, type RegionWindow } from '../map/regionWindow'
import { projectedRegionGraticule } from './regionGraticule'
import { createSelectionFrame, describeSelection, editedWindow } from './regionSelectionFrame'
import { GLIDE_MS, glidedView, viewInFrame, type RegionView } from './regionViewGlide'
import { minTerrainSpanKm } from './terrainTiles'
import type { RiverData } from './types'
import type { RegionContext } from './useRegionContext'
import { createOvershootDetector, MAX_REGION_SPAN_KM } from '../map/crossScaleZoom'
import CrossScaleZoomHint from '../../components/map/CrossScaleZoomHint'

interface PackMapProps {
  window: PackWindow
  /**
   * Base image URL, or null while loading. `window` is where the picture is
   * registered when it is not a picture of the current selection: one kept
   * from the previous selection while the new one is being sampled.
   */
  base: { url: string; opacity?: number; pixelated?: boolean; window?: PackWindow } | null
  context?: RegionContext | null
  loading?: boolean
  rivers: RiverData | null
  riverOpacity?: number
  graticuleOpacity: number
  tileCoverage?: {
    boxes: Array<{ latMin: number; latMax: number; lonMin: number; lonMax: number; color: string; tier: string }>
    gridOpacity: number
    tintOpacity: number
  }
  pin: LonLat | null
  onHover: (ll: LonLat | null) => void
  onLockPoint: (ll: LonLat) => void
  /** Fired when the user deliberately scrolls out past minZoom to return to the global map. */
  onZoomOutPastMin?: () => void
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

function degreeLabel(value: number, isLat: boolean): string {
  const hemi = isLat ? (value >= 0 ? 'N' : 'S') : value >= 0 ? 'E' : 'W'
  return `${Number(Math.abs(value).toFixed(2))}°${hemi}`
}

const LABEL_STYLE =
  'font: 10px/1.4 ui-monospace, monospace; color: #8c7355; background: rgba(248,244,233,0.75);' +
  'padding: 0 3px; border-radius: 2px; white-space: nowrap;'

function labelIcon(text: string, anchor: [number, number]): L.DivIcon {
  return L.divIcon({
    className: '',
    html: `<span style="${LABEL_STYLE}">${text}</span>`,
    iconSize: [34, 14],
    iconAnchor: anchor,
  })
}

export default function PackMap({
  window,
  base,
  context,
  loading,
  rivers,
  riverOpacity = 1,
  graticuleOpacity,
  tileCoverage,
  pin,
  onHover,
  onLockPoint,
  onZoomOutPastMin,
  onScaleChange,
  viewResetRevision = 0,
  onSelectionChange,
  selectionLocked = false,
}: PackMapProps) {
  const { t } = useTranslation('map')
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const rendererRef = useRef<L.Canvas | null>(null)
  const riversRef = useRef<L.LayerGroup | null>(null)
  const graticuleRef = useRef<L.LayerGroup | null>(null)
  const coverageRef = useRef<L.LayerGroup | null>(null)
  const pinRef = useRef<L.CircleMarker | null>(null)
  const baseLayerRef = useRef<{ overlay: L.ImageOverlay; key: string } | null>(null)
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
  hoverRef.current = onHover
  lockRef.current = onLockPoint
  zoomOutPastMinRef.current = onZoomOutPastMin
  const scaleChangeRef = useRef(onScaleChange)
  scaleChangeRef.current = onScaleChange
  const appliedResetRevision = useRef(0)

  useEffect(() => {
    const element = containerRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      const map = mapRef.current
      if (!map || !zoomOutPastMinRef.current) return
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
    }
  }, [])
  // Base raster load state (the topo composite is ~10 MB and the first render
  // of a pack can take tens of seconds server-side) — a debug-grade badge.
  const [baseLoading, setBaseLoading] = useState(false)
  const [fullArea, setFullArea] = useState(false)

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
    })
    mapRef.current.createPane('region-context').style.zIndex = '200'
    mapRef.current.createPane('region-boundary').style.zIndex = '410'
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
      graticuleRef.current = null
      pinRef.current = null
    }
  }, [])

  // Pointer events — rebound whenever the window (pack) changes so the
  // km → degrees conversion always uses the current geometry.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const bounds = boundsOf(window)
    const container = map.getContainer()
    let frame = 0
    let pending: L.LatLng | null = null
    let touch = false
    const point = (latlng: L.LatLng) => bounds.contains(latlng) ? kmToLonLat(latlng.lng, latlng.lat, window) : null
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || event.buttons) return
      pending = event.target instanceof Element && event.target.closest('.leaflet-control') ? null : map.mouseEventToLatLng(event)
      if (!frame) frame = requestAnimationFrame(() => {
        frame = 0
        hoverRef.current(pending ? point(pending) : null)
      })
    }
    const lock = (event: L.LeafletMouseEvent) => {
      const location = point(event.latlng)
      if (location) lockRef.current(location)
    }
    const pointerDown = (event: PointerEvent) => { touch = event.pointerType === 'touch' || event.pointerType === 'pen' }
    const click = (event: L.LeafletMouseEvent) => { if (touch) lock(event) }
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
    map.on('dblclick', lock)
    return () => {
      cancelAnimationFrame(frame)
      container.removeEventListener('pointerdown', pointerDown)
      container.removeEventListener('pointermove', move, true)
      container.removeEventListener('pointerleave', leave)
      map.off('click', click)
      map.off('dblclick', lock)
    }
  }, [window])

  // The surround is expected to cover three times the current selection,
  // whichever selection its picture was last sampled for. Its identity follows
  // the selection only, so that the framing does not rerun on every render.
  const hasSurround = context !== null
  const contextWindow = useMemo(() => hasSurround ? regionContextWindow(window) : null, [hasSurround, window])
  const frameAction = contextWindow ? 'context' : fullArea ? 'fill' : 'fit'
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
    if (framingRef.current?.window !== window) framingRef.current = { window, mode: 'default' }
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
        map.setMaxBounds(contextWindow ? boundsOf(contextWindow) : bounds)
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
      const contextZoom = contextWindow ? zooms.fit - 0.5 : zooms.fill
      const minZoom = contextWindow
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
    map.setMaxBounds(contextWindow ? boundsOf(contextWindow) : bounds)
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
  }, [window, contextWindow])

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
    if (!context) {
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
  }, [context, window])

  // The selection's dashed boundary always follows the current selection.
  useEffect(() => {
    const map = mapRef.current
    if (!map || !context) return
    const bounds = boundsOf(window)
    const group = L.layerGroup([
      L.rectangle(bounds, { pane: 'region-boundary', color: '#071521', weight: 3, fill: false, interactive: false }),
      L.rectangle(bounds, { pane: 'region-boundary', color: '#e2f5ff', weight: 1.5, dashArray: '6 5', fill: false, interactive: false }),
    ]).addTo(map)
    return () => { group.remove() }
  }, [context, window])

  // Selection frame: its border moves the selection, its corners resize it.
  // While a refinement runs the frame is withdrawn; the boundary stays drawn.
  const selectionChange = useRef(onSelectionChange)
  selectionChange.current = onSelectionChange
  useEffect(() => {
    const map = mapRef.current
    if (!map || !context || !onSelectionChange || selectionLocked) return
    const frame = createSelectionFrame({
      map, spanKm: window.extentKmX, minSpanKm: minTerrainSpanKm, maxSpanKm: MAX_REGION_SPAN_KM,
      moveTitle: t('packs.frame.move'), resizeTitle: t('packs.frame.resize'),
      describe: (edit) => describeSelection(edit, window),
      onChange: (edit) => {
        const next = editedWindow(edit, window)
        const current: RegionWindow = { lat: window.centerLat, lon: window.centerLon, spanKm: window.extentKmX }
        if (encodeRegionWindow(next) !== encodeRegionWindow(current)) selectionChange.current?.(next)
      },
    })
    return () => frame.remove()
  }, [window, context, onSelectionChange, selectionLocked, t])

  // Base layer. A picture kept from the previous selection stays on the map,
  // registered where it was cut, and fades out once the new one has loaded.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const shown = baseLayerRef.current
    if (!base) {
      shown?.overlay.remove()
      baseLayerRef.current = null
      setBaseLoading(false)
      return
    }
    const registered = base.window ?? window
    const bounds = registered === window || sameWindow(registered, window) ? boundsOf(registered) : keptBounds(registered, window)
    if (shown?.key === base.url) {
      shown.overlay.setBounds(bounds)
      return
    }
    if (!shown) setBaseLoading(true)
    const overlay = L.imageOverlay(base.url, bounds, {
      opacity: 0,
      className: base.pixelated ? 'atlas-region-field' : undefined,
    })
    overlay.setZIndex(-1)
    overlay.on('load', () => {
      overlay.setOpacity(base.opacity ?? 1)
      setBaseLoading(false)
      globalThis.setTimeout(() => {
        overlay.getElement()?.style.removeProperty('transition')
        if (shown) shown.overlay.remove()
      }, CROSSFADE_MS + 80)
    })
    overlay.on('error', () => {
      overlay.remove()
      if (baseLayerRef.current?.overlay === overlay) baseLayerRef.current = null
      setBaseLoading(false)
    })
    baseLayerRef.current = { overlay, key: base.url }
    overlay.addTo(map)
    overlay.getElement()!.style.transition = `opacity ${CROSSFADE_MS}ms ease`
  }, [base, window])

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
          weight: Number(weight),
          color: RIVER_INK,
          opacity: 0.92 * riverOpacity,
          dashArray: regime === '1' ? RIVER_DASH : undefined,
          renderer: rendererRef.current ?? undefined,
          interactive: false,
        }),
      )
    }
    riversRef.current = group
    group.addTo(map)
  }, [rivers, riverOpacity, window])

  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (graticuleRef.current) {
      map.removeLayer(graticuleRef.current)
      graticuleRef.current = null
    }
    const group = L.layerGroup()
    for (const { paths, coordinate, latitude } of projectedRegionGraticule(contextWindow ?? window)) {
      const lines = paths.map(path => path.map(([x, y]) => L.latLng(y, x)))
      group.addLayer(L.polyline(lines, { pane: 'region-graticule', color: GRATICULE_INK, weight: 1,
        interactive: false }))
      const lastLine = lines[lines.length - 1]
      const anchor = latitude ? lastLine[lastLine.length - 1] : lines[0][0]
      if (anchor) group.addLayer(L.marker(anchor, { pane: 'region-graticule', interactive: false,
        icon: labelIcon(degreeLabel(coordinate, latitude), latitude ? [28, 7] : [17, 16]) }))
    }
    graticuleRef.current = group
    group.addTo(map)
  }, [contextWindow, window])

  useEffect(() => {
    const pane = mapRef.current?.getPane('region-graticule')
    if (pane) pane.style.opacity = String(graticuleOpacity)
  }, [graticuleOpacity])

  // Refinement tile grid & tier coverage tint.
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    if (coverageRef.current) {
      map.removeLayer(coverageRef.current)
      coverageRef.current = null
    }
    if (!tileCoverage || (tileCoverage.gridOpacity <= 0 && tileCoverage.tintOpacity <= 0)) return
    const group = L.layerGroup()
    for (const box of tileCoverage.boxes) {
      const corners = [
        lonLatToKm({ lon: box.lonMin, lat: box.latMin }, window),
        lonLatToKm({ lon: box.lonMax, lat: box.latMin }, window),
        lonLatToKm({ lon: box.lonMax, lat: box.latMax }, window),
        lonLatToKm({ lon: box.lonMin, lat: box.latMax }, window),
      ]
      if (corners.some(c => !c)) continue
      const latlngs = corners.map(c => L.latLng(c!.y, c!.x))
      group.addLayer(L.polygon(latlngs, {
        pane: 'region-coverage',
        interactive: false,
        color: box.color,
        weight: tileCoverage.gridOpacity > 0 ? 1.5 : 0,
        opacity: tileCoverage.gridOpacity,
        fill: tileCoverage.tintOpacity > 0,
        fillColor: box.color,
        fillOpacity: 0.2 * tileCoverage.tintOpacity,
      }))
    }
    coverageRef.current = group
    group.addTo(map)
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
      {onZoomOutPastMin && atMinZoom && (
        <CrossScaleZoomHint
          label={t('viewer.transitionToGlobal')}
          progress={zoomOutProgress}
        />
      )}
      {base && <button type="button" onClick={() => changeFrame.current?.(frameAction === 'fit')}
        className="atlas-tool-button absolute right-3 top-3 z-[500] min-h-11 text-xs lg:min-h-8"
        title={t(`packs.frame.${frameAction}Hint`)}>
        <AtlasIcon name="frame" className="size-4" /> {t(`packs.frame.${frameAction}`)}
      </button>}
      {context && <div className="pointer-events-none absolute bottom-3 left-3 z-[500] flex max-w-[92%] items-center gap-2 rounded border border-space-border bg-space-bg/90 px-2 py-1 text-[11px] text-gray-200">
        <span aria-hidden="true" className="w-4 border-t-2 border-dashed border-gray-100" />
        {t(selectionLocked ? 'packs.frame.locked' : onSelectionChange ? 'packs.frame.editable'
          : context.currentReference ? 'packs.frame.currentReference' : 'packs.frame.contextReference')}
      </div>}
      {(baseLoading || loading) && (
        <div className="absolute top-3 left-3 z-[500] pointer-events-none">
          <span className="inline-block animate-pulse bg-space-panel/90 border border-space-border rounded px-2 py-1 text-xs text-neon-cyan font-mono">
            {t('packs.loadingBase')}
          </span>
        </div>
      )}
    </>
  )
}

/** Regime accessor — legacy packs without a regime channel read as perennial. */
function riverRegime(rivers: RiverData, i: number): number {
  return rivers.regimes[i] ?? 0
}
