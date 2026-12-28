import { useEffect, useMemo, useRef, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import L from 'leaflet'
import type { RegionWindow } from '../map/regionWindow'
import type { LonLat } from '../map/utils/mapCoords'
import { kmToLonLat, lonLatToKm, type PackWindow } from './packCoords'
import { paintRelief } from './regionRelief'
import { riverSegments, riverHighlight } from './regionPackLayers'
import type { RiverData } from './types'
import type { ElevationRaster } from './elevationRaster'

export type RiverHit = NonNullable<ReturnType<ReturnType<typeof riverSegments>>>
export interface Browse {
  sample?: (size: number, tile?: { x: number; y: number; span: number }) => MessagePort
  min: number
  max: number
  sea: number
  shade: boolean
  onView: (view: RegionWindow) => void
  preview?: PackWindow
  footprints: PackWindow[]
  editing: boolean
  onRiver: (hit?: RiverHit) => void
  selected?: RiverHit
}

// Request only visible blocks from the worker that already holds the decoded global elevation.
export function usePackBrowse(ref: RefObject<L.Map | null>, frame: PackWindow, browse?: Browse) {
  const latest = useRef(browse)
  latest.current = browse
  const enabled = !!browse,
    available = !!browse?.sample,
    shade = browse?.shade
  useEffect(() => {
    const map = ref.current
    if (!map || !enabled) return
    const report = () => {
      const p = map.getCenter(),
        size = map.getSize(),
        k = 2 ** -map.getZoom()
      latest.current?.onView({ ...kmToLonLat(p.lng, p.lat, frame), spanKm: size.x * k, spanKmY: size.y * k })
    }
    map.on('moveend resize', report)
    report()
    return () => {
      map.off('moveend resize', report)
    }
  }, [ref, frame, enabled])
  useEffect(() => {
    const map = ref.current
    if (!map || !available) return
    class Ground extends L.GridLayer {
      createTile(coords: L.Coords, done: L.DoneCallback) {
        const el = document.createElement('canvas')
        const span = 256 * 2 ** -coords.z
        const options = latest.current
        if (!options?.sample) {
          queueMicrotask(() => done(undefined, el))
          return el
        }
        // Keep one neighbouring sample for the relief derivative on each tile edge.
        const step = span / 112
        const port = options.sample(114, {
          x: coords.x * span - step,
          y: -coords.y * span + step,
          span: span + 2 * step,
        })
        port.onmessage = ({ data }: MessageEvent<ElevationRaster | null>) => {
          port.close()
          if (data)
            paintRelief(el, data, options.min, options.max, options.sea, {
              shade: !!shade,
              contours: false,
              cellM: step * 1000,
              halo: 1,
            })
          done(undefined, el)
        }
        return el
      }
    }
    const layer = new Ground({
      pane: 'tilePane',
      minZoom: -12,
      maxZoom: 24,
      updateWhenIdle: false,
      updateInterval: 80,
      keepBuffer: 2,
    }).addTo(map)
    return () => {
      layer.remove()
    }
  }, [ref, frame, available, shade])
  const preview = browse?.preview,
    outlines = browse?.footprints
  useEffect(() => {
    const map = ref.current
    if (!map || !outlines) return
    const group = L.layerGroup().addTo(map)
    for (const f of preview ? [preview] : outlines) {
      const pts: L.LatLngExpression[] = []
      for (const [u, v] of [
        [-1, 1],
        [1, 1],
        [1, -1],
        [-1, -1],
      ]) {
        const { x, y } = lonLatToKm(kmToLonLat((u * f.extentKmX) / 2, (v * f.extentKmY) / 2, f), frame)
        pts.push([y, x])
      }
      L.polygon(pts, {
        pane: 'region-boundary',
        interactive: false,
        weight: 2,
        color: preview ? '#fff398' : '#edfff7',
        dashArray: '6 5',
        fill: false,
      }).addTo(group)
    }
    return () => {
      group.remove()
    }
  }, [ref, frame, preview, outlines])
  useEffect(() => {
    const map = ref.current
    if (!map || !preview) return
    const center = map.getCenter(),
      zoom = map.getZoom()
    const { x, y } = lonLatToKm({ lon: preview.centerLon, lat: preview.centerLat }, frame)
    const size = map.getSize()
    map.setView([y, x], Math.log2(Math.min(size.x / preview.extentKmX, size.y / preview.extentKmY) * 0.7), {
      animate: false,
    })
    return () => {
      if (map.getPane('mapPane')) map.setView(center, zoom, { animate: false })
    }
  }, [preview, ref, frame])
}

export function useRiverPick(
  ref: RefObject<L.Map | null>,
  frame: PackWindow,
  rivers: RiverData | null,
  browse: Browse | undefined,
  onPoint: (ll: LonLat) => void,
) {
  const { t } = useTranslation('map')
  const latest = useRef({ browse, onPoint })
  latest.current = { browse, onPoint }
  const enabled = !!browse && !browse.editing && !browse.preview
  const find = useMemo(() => rivers && riverSegments(rivers), [rivers])
  const stroke = useMemo(() => rivers && riverHighlight(rivers), [rivers])
  const selected = browse?.selected
  useEffect(() => {
    const map = ref.current
    if (!map || !enabled) return
    const node = map.getContainer()
    let touch = false,
      moving = false,
      raf = 0
    const marker = L.polyline([], {
      weight: 6,
      color: '#37efff',
      opacity: 1,
      interactive: false,
      pane: 'region-boundary',
    })
    const tip = L.tooltip({ direction: 'top', offset: [0, -10], className: 'region-flow' })
    function light(hit?: RiverHit) {
      if (!hit || !stroke || !rivers?.segs[hit.index]) {
        marker.remove()
        return
      }
      marker.setLatLngs(stroke(hit.index) as L.LatLngExpression[][]).addTo(map!)
    }
    function clear() {
      cancelAnimationFrame(raf)
      tip.remove()
      node.style.cursor = ''
      light(selected)
    }
    function lookup(p: L.LatLng, px: number) {
      if (Math.abs(p.lng) > frame.extentKmX / 2 || Math.abs(p.lat) > frame.extentKmY / 2) return
      return find?.({ x: p.lng, y: p.lat }, px * 2 ** -map!.getZoom())
    }
    const down = (e: PointerEvent) => {
      touch = e.pointerType !== 'mouse'
      clear()
    }
    const move = (e: PointerEvent) => {
      if (moving || e.buttons || e.pointerType !== 'mouse' || !find) return
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const hit = lookup(map.mouseEventToLatLng(e), 10)
        if (!hit) {
          clear()
          return
        }
        node.style.cursor = 'pointer'
        light(hit)
        tip
          .setLatLng([hit.y, hit.x])
          .setContent(t('desk.flowTip', { flow: +hit.flow.toPrecision(3) }))
          .addTo(map)
      })
    }
    const click = (e: L.LeafletMouseEvent) => {
      const hit = lookup(e.latlng, touch ? 20 : 10)
      latest.current.browse?.onRiver(hit)
      latest.current.onPoint(kmToLonLat(hit?.x ?? e.latlng.lng, hit?.y ?? e.latlng.lat, frame))
    }
    const start = () => {
        moving = true
        clear()
      },
      end = () => {
        moving = false
      }
    light(selected)
    node.addEventListener('pointerdown', down)
    node.addEventListener('pointermove', move)
    node.addEventListener('pointerleave', clear)
    map.on('click', click).on('movestart', start).on('moveend', end)
    return () => {
      cancelAnimationFrame(raf)
      tip.remove()
      marker.remove()
      node.style.cursor = ''
      map.off('click', click).off('movestart', start).off('moveend', end)
      node.removeEventListener('pointerdown', down)
      node.removeEventListener('pointermove', move)
      node.removeEventListener('pointerleave', clear)
    }
  }, [ref, enabled, find, selected, frame, rivers, stroke, t])
}
