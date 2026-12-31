import { Cartesian2, Cartesian3, Cartographic, Matrix4, type Viewer } from 'cesium'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cityDisplayName, type CityCatalogEntry } from '../../api/city'
import { useSettlements } from '../map/useSettlements'
import type { ExploreCameraController } from './exploreCamera'
import { labelMeasure, settlementLabelStyle } from '../map/settlementLayer'
import { guidance, markerAt, navigationPlaces, visibleMarkers, type Location, type Marker, type MarkerBounds, type Place } from './navigationModel'
import './exploreNavigation.css'

export interface NavigationView {
  viewer: Viewer
  controller: ExploreCameraController
}

interface Props {
  view: NavigationView | null
  world: string
  planet: string
  branch: string | null
  radiusKm: number
  cities?: CityCatalogEntry[]
  onFlyTo: (lat: number, lon: number, heightKm: number) => void
}

type Destination = Location | Place
const DEG = 180 / Math.PI

function readCourse(viewer: Viewer, to: Location, radiusKm: number) {
  const { latitude, longitude } = viewer.camera.positionCartographic
  return guidance({ lat: latitude * DEG, lon: longitude * DEG }, to, radiusKm, viewer.camera.heading * DEG)
}

export default function ExploreNavigation({ view, world, planet, branch, radiusKm, cities, onFlyTo }: Props) {
  const { t } = useTranslation('map')
  const [target, setTarget] = useState<Destination | null>(null)
  const [course, setCourse] = useState<ReturnType<typeof guidance> | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [miss, setMiss] = useState(false)
  const [enabled, setEnabled] = useState(true)
  const [overview, setOverview] = useState(false)
  const layer = useRef<HTMLDivElement>(null)
  const pin = useRef<HTMLDivElement>(null)
  const markers = useRef<Marker[]>([])
  const visible = !!view && enabled && overview
  const settlements = useSettlements(visible ? world : undefined, branch)
  const places = useMemo(() => navigationPlaces(planet, cities, settlements.data), [planet, cities, settlements.data])
  const label = useCallback((place: Place) => cityDisplayName(place, tier => t(`settlement.tierLabel.${tier}`)), [t])
  const fly = useCallback((point: Destination) => {
    setChoosing(false)
    // Frame the district at a scale close to the city page's aerial entry.
    const radiusM = 'radiusM' in point ? point.radiusM ?? 0 : 0
    onFlyTo(point.lat, point.lon, Math.max(1.2, 2 * radiusM / 1000))
  }, [onFlyTo])
  const select = useCallback((point: Destination) => {
    if (!choosing) return fly(point)
    setTarget(point)
    setCourse(null)
    setChoosing(false)
  }, [choosing, fly])

  // Read the camera after Cesium has updated it. Moving the pin never rerenders the scene.
  useEffect(() => {
    if (!view) { setOverview(false); return }
    const { viewer, controller } = view
    const scene = viewer.scene
    const carto = target && Cartographic.fromDegrees(target.lon, target.lat)
    const worldPoint = new Cartesian3()
    const pixel = new Cartesian2()
    let last = -Infinity
    let lastCourse: ReturnType<typeof guidance> | undefined
    let high: boolean | undefined
    return scene.postRender.addEventListener(() => {
      // Hide the label layer on approach, keeping street entries free of settlement requests.
      const above = controller.aglM >= 5000
      if (high !== above) {
        high = above
        setOverview(above)
      }
      if (!target || !carto || !pin.current) return
      const now = performance.now()
      if (now - last >= 150) {
        last = now
        const next = readCourse(viewer, target, radiusKm)
        if (next.km !== lastCourse?.km || next.relative !== lastCourse.relative || next.bearing !== lastCourse.bearing) {
          lastCourse = next
          setCourse(next)
        }
        carto.height = scene.globe.getHeight(carto) ?? target.heightM ?? 0
        scene.globe.ellipsoid.cartographicToCartesian(carto, worldPoint)
      }
      const front = Cartesian3.dot(worldPoint, viewer.camera.positionWC) >= Cartesian3.magnitudeSquared(worldPoint)
      const p = front && scene.cartesianToCanvasCoordinates(worldPoint, pixel)
      pin.current.hidden = !p
      if (p) pin.current.style.transform = `translate(${p.x}px,${p.y}px)`
    })
  }, [view, target, radiusKm])

  // Small reusable DOM pool. Keep all pointer gestures on Cesium's canvas,
  // including drags starting over a name. The buttons also work with Tab/Enter.
  useEffect(() => {
    const host = layer.current
    if (!view || !host || !visible) return
    const { viewer } = view
    const { scene, camera, canvas } = viewer
    const pool: HTMLButtonElement[] = []
    const labels = new Map<Place, { text: string; width: number }>()
    const measure = labelMeasure()
    const widthFor = (place: Place) => {
      const cached = labels.get(place)
      if (cached) return cached.width
      const text = label(place)
      const width = Math.min(220, Math.ceil(w * 0.6), measure(text, settlementLabelStyle(place.tier).font) + 32)
      labels.set(place, { text, width })
      return width
    }
    const point = new Cartesian3()
    const pixel = new Cartesian2()
    const radiusM = radiusKm * 1000
    const project = (place: Place) => {
      Cartesian3.fromElements(place.x, place.y, place.z, point)
      Cartesian3.multiplyByScalar(point, radiusM + (place.heightM ?? 0), point)
      return scene.cartesianToCanvasCoordinates(point, pixel)
    }
    const last = new Matrix4()
    const current = new Matrix4()
    let w = 0
    let h = 0
    // The navigation card can change size without a camera move. Measure only
    // on resize, never on the per-frame projection path.
    const controls = host.closest('.atlas-workbench')?.querySelectorAll('[data-explore-obstacle]')
    let obstacles: MarkerBounds[] = []
    const coarse = window.matchMedia('(any-pointer: coarse)')
    const measureControls = () => {
      const origin = host.getBoundingClientRect()
      obstacles = Array.from(controls ?? [], element => {
        const r = element.getBoundingClientRect()
        return { left: r.left - origin.left, right: r.right - origin.left,
          top: r.top - origin.top, bottom: r.bottom - origin.top }
      })
      w = 0
      scene.requestRender()
    }
    const observer = new ResizeObserver(measureControls)
    observer.observe(host)
    controls?.forEach(element => observer.observe(element))
    coarse.addEventListener('change', measureControls)
    const draw = () => {
      Matrix4.multiply(camera.frustum.projectionMatrix, camera.viewMatrix, current)
      if (w === canvas.clientWidth && h === canvas.clientHeight && Matrix4.equals(last, current)) return
      Matrix4.clone(current, last)
      if (w !== canvas.clientWidth) labels.clear()
      w = canvas.clientWidth
      h = canvas.clientHeight
      const layout = visibleMarkers(places, camera.positionWC, radiusM, w, h, project, widthFor, obstacles, coarse.matches)
      for (let i = 0; i < layout.length; i++) {
        const { place, left, width, x, y, halfHeight } = layout[i]
        if (!pool[i]) {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'explore-place'
          button.onclick = () => select(markers.current[i].place)
          host.append(button)
          pool.push(button)
        }
        const button = pool[i]
        button.hidden = false
        if (button.dataset.place !== place.id) {
          button.classList.remove('hovered')
          button.dataset.place = place.id
          const style = settlementLabelStyle(place.tier)
          button.dataset.tier = place.tier
          button.style.font = style.font
          button.style.height = button.style.lineHeight = 2 * halfHeight + 'px'
          button.style.color = style.color
          button.dataset.city = String(place.city)
          button.textContent = labels.get(place)!.text
          button.setAttribute('aria-label', button.textContent + (place.city ? ' · ' + t('explore.nav.blocks') : ''))
        }
        button.style.width = width + 'px'
        button.classList.toggle('flipped', x - left > width / 2)
        button.style.transform = `translate(${left}px,${y - halfHeight}px)`
      }
      for (let i = layout.length; i < pool.length; i++) pool[i].hidden = true
      markers.current = layout
    }
    const remove = scene.postRender.addEventListener(draw)
    return () => {
      remove()
      observer.disconnect()
      coarse.removeEventListener('change', measureControls)
      host.replaceChildren()
      markers.current = []
    }
  }, [view, visible, places, label, radiusKm, select, t])

  useEffect(() => {
    if (!view) return
    const { canvas } = view.viewer
    let down: { x: number; y: number; touch: boolean } | null = null
    let timer: number | undefined
    let hovered: Element | undefined
    const cancel = () => {
      down = null
      window.clearTimeout(timer)
    }
    const start = (e: PointerEvent) => {
      cancel()
      if (e.button === 0 && e.isPrimary && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        down = { x: e.clientX, y: e.clientY, touch: e.pointerType === 'touch' }
      }
    }
    const move = (e: PointerEvent) => {
      if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) down = null
      const hit = !e.buttons && markerAt(markers.current, e.offsetX, e.offsetY)
      canvas.style.cursor = hit ? 'pointer' : choosing ? 'crosshair' : ''
      const button = hit ? layer.current?.children[markers.current.findIndex(m => m.place === hit)] : undefined
      if (button === hovered) return
      hovered?.classList.remove('hovered')
      hovered = button
      hovered?.classList.add('hovered')
    }
    const leave = () => {
      hovered?.classList.remove('hovered')
      hovered = undefined
    }
    const click = (e: MouseEvent) => {
      if (!down || e.detail > 1 || e.button !== 0 || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return
      const place = markerAt(markers.current, e.offsetX, e.offsetY, down.touch)
      down = null
      if (!place && !choosing) return
      const selected = place ?? view.controller.pickLocation(e.offsetX, e.offsetY)
      // The second pointerdown cancels this action before the native double-click.
      timer = window.setTimeout(() => {
        if (selected) select(selected)
        else setMiss(true)
      }, 300)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { cancel(); setChoosing(false) }
    }
    if (choosing) canvas.style.cursor = 'crosshair'
    canvas.addEventListener('pointerdown', start)
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointercancel', cancel)
    canvas.addEventListener('pointerleave', leave)
    canvas.addEventListener('click', click)
    canvas.addEventListener('dblclick', cancel)
    window.addEventListener('keydown', escape)
    return () => {
      cancel()
      hovered?.classList.remove('hovered')
      canvas.style.cursor = ''
      canvas.removeEventListener('pointerdown', start)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointercancel', cancel)
      canvas.removeEventListener('pointerleave', leave)
      canvas.removeEventListener('click', click)
      canvas.removeEventListener('dblclick', cancel)
      window.removeEventListener('keydown', escape)
    }
  }, [view, choosing, select])

  if (!view) return null
  const title = target && ('id' in target ? label(target) : `${target.lat.toFixed(5)}°, ${target.lon.toFixed(5)}°`)
  return <>
    <div className="pointer-events-none absolute inset-0 overflow-hidden" ref={layer} />
    {target && <div ref={pin} className="explore-target" data-testid="explore-target-pin" />}
    <div className="explore-nav-viewport">
      <div data-explore-obstacle className="explore-navigation">
        <div className="explore-nav flex shrink-0 items-center gap-1 p-1">
          {overview && <button aria-pressed={enabled} data-testid="explore-markers" type="button"
            title={t('explore.nav.placesHint')} onClick={() => setEnabled(v => !v)}>
            <span className="text-amber-300">◆</span> {t('explore.nav.places')}
          </button>}
          <button type="button" data-testid="explore-choose-target" aria-pressed={choosing}
            onClick={() => { setMiss(false); setChoosing(v => !v) }}>
            <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <circle cx="10" cy="10" r="6"/><path d="M10 1v5m0 8v5M1 10h5m8 0h5"/><circle cx="10" cy="10" r="1"/>
            </svg>
            {t(choosing ? 'explore.nav.cancel' : target ? 'explore.nav.replace' : 'explore.nav.choose')}
          </button>
        </div>
        {choosing && <div role="status" className="explore-nav px-3 py-2">
          {t(miss ? 'explore.nav.miss' : visible && settlements.isError ? 'explore.nav.failed' : 'explore.nav.hint')}
        </div>}
        {!choosing && !target && visible && settlements.isError && <div role="status" className="explore-nav px-3 py-2">{t('explore.nav.failed')}</div>}
        {!choosing && target && course && <div className="explore-nav explore-route" data-testid="explore-route">
          <div className="flex min-w-0 items-center gap-2 px-1">
            <div className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-amber-200/40 bg-amber-300/10 text-amber-300">
              {course.relative == null ? '◎' :
                <svg viewBox="0 0 24 24" width="22" height="22" style={{ transform: `rotate(${course.relative}deg)` }}
                  aria-label={t('explore.nav.direction')} role="img">
                  <path fill="currentColor" d="M12 2 20 22 12 17 4 22Z"/>
                </svg>}
            </div>
            <div className="min-w-0">
              <div className="max-w-52 truncate font-medium" title={title ?? undefined}>{title}</div>
              <div className="mt-0.5 font-mono text-amber-200" title={t('explore.nav.distance')}>
                {course.km < 1 ? Math.round(course.km * 1000) + ' m' : course.km.toFixed(2) + ' km'}
                {' · '}{course.bearing !== null ? Math.round(course.bearing) % 360 + '°'
                  : t(course.km < 0.001 ? 'explore.nav.above' : 'explore.nav.antipode')}
              </div>
            </div>
          </div>
          <div className="explore-route-actions">
            <button type="button" className="flex-1 explore-nav-fly" data-testid="explore-fly" onClick={() => fly(target)}>{t('explore.nav.fly')}</button>
            <button type="button" className="flex-1" data-testid="explore-clear" onClick={() => { setTarget(null); setChoosing(false) }}>{t('explore.nav.clear')}</button>
          </div>
        </div>}
      </div>
    </div>
  </>
}
