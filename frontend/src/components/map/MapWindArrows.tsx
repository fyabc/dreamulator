/**
 * MapWindArrows — rAF-driven canvas overlay for surface wind arrows
 * on the globe and live flat maps.  Screen-space direction comes from the globe projector
 * (analytical tangent projection, no numerical finite differences).
 */
import { useEffect, useRef, useCallback } from 'react'
import type { VoronoiCell } from '../../viewers/map/types'
import { earthReference } from '../../viewers/map/earthReference'
import { HEAD_DEPTH, HEAD_HALF_WIDTH, WindArrowSpacing, windArrowLength } from './windArrowLayout'

export type WindArrowProjector = (lon: number, lat: number) => ({
  x: number; y: number; edgeFade: number; zoomScale: number
  ex: number; ey: number; nx: number; ny: number
}) | null

interface Props {
  projectRef: React.MutableRefObject<WindArrowProjector | null>
  flatViewport?: { width: number; height: number }
  voronoiCells: VoronoiCell[]
  windOpacity: number
  /** For EPS, the rows and columns are the original Gaussian grid. */
  modelGridColumns?: number
  fixedScale?: boolean
  /** Monthly wind (tech debt 24): N×12 east/north components in mesh-cell
   *  order.  When both are provided the arrows show month `month` instead of
   *  the annual-mean wind. */
  monthlyWindEast?: Float32Array | null
  monthlyWindNorth?: Float32Array | null
  month?: number
  months?: number
  /** Deviation mode (developer diagnostic): arrows show the *vector error*
   *  (model wind − NCEP observed wind) instead of the model wind, coloured by
   *  the deviation magnitude (red = model stronger, blue = weaker). */
  deviation?: boolean
}

const GRID_STEP = 4.5
const ARROW_SCALE = 0.6
const MODEL_WIND_COLUMNS = 32

function tempColor(tC: number): string {
  const clamped = Math.min(Math.max(tC, -10), 25)
  return `hsl(${240 - (clamped + 10) / 35 * 240}, 70%, 50%)`
}

function devColor(dMag: number): string {
  const clamped = Math.min(Math.max(dMag, 0), 10)
  return `hsl(${240 - (clamped / 10) * 240}, 70%, 50%)`
}

export default function MapWindArrows({
  projectRef, flatViewport, voronoiCells, windOpacity, modelGridColumns, fixedScale = Boolean(modelGridColumns),
  monthlyWindEast = null, monthlyWindNorth = null, month = 0, months = 12,
  deviation = false,
}: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const rafRef = useRef<number>(0)
  const arrowsRef = useRef<{ lon: number; lat: number; u: number; v: number; color: string }[]>([])
  const maxSpdRef = useRef(0)
  const enabled = windOpacity > 0 && voronoiCells.length > 0

  useEffect(() => {
    if (!enabled) { arrowsRef.current = []; return }
    type E = { lon: number; lat: number; u: number; v: number; tC: number }
    const all: E[] = []
    let mx = 0
    const useMonthly = months > 0 && month >= 0 && month < months &&
      monthlyWindEast?.length === voronoiCells.length * months && monthlyWindNorth?.length === monthlyWindEast.length
    const stride = modelGridColumns ? Math.max(1, Math.round(modelGridColumns / MODEL_WIND_COLUMNS)) : 1
    // CVT cells are irregular. Choose one representative close to each bin centre.
    const nativeBins = fixedScale && !modelGridColumns ? new Map<number, { wind: E; distance: number }>() : null
    const binDegrees = 360 / MODEL_WIND_COLUMNS
    for (let i = 0; i < voronoiCells.length; i++) {
      if (modelGridColumns && ((i % modelGridColumns) % stride || Math.floor(i / modelGridColumns) % stride)) continue
      const c = voronoiCells[i]
      let u: number, v: number
      if (useMonthly) {
        u = monthlyWindEast[i * months + month]
        v = monthlyWindNorth[i * months + month]
      } else {
        u = c.wind_east_m_s as number
        v = c.wind_north_m_s as number
        if (deviation) {
          const [owE, owN] = earthReference().observedWindAt(c.lat ?? 0, c.lon ?? 0)
          u -= owE
          v -= owN
        }
      }
      if (u == null || v == null || !Number.isFinite(u) || !Number.isFinite(v)) continue
      const s = Math.sqrt(u * u + v * v); if (s > mx) mx = s
      const wind = { lon: c.lon ?? 0, lat: c.lat ?? 0, u, v, tC: deviation ? s : (c.temperature_C ?? 0) }
      if (nativeBins) {
        const x = (((wind.lon + 180) % 360 + 360) % 360) / binDegrees
        const y = (wind.lat + 90) / binDegrees
        const ix = Math.floor(x)
        const iy = Math.min(MODEL_WIND_COLUMNS / 2 - 1, Math.floor(y))
        const key = iy * MODEL_WIND_COLUMNS + ix
        const distance = (x - ix - 0.5) ** 2 + (y - iy - 0.5) ** 2
        const existing = nativeBins.get(key)
        if (!existing || distance < existing.distance) nativeBins.set(key, { wind, distance })
      } else all.push(wind)
    }
    if (nativeBins) {
      arrowsRef.current = Array.from(nativeBins.values(), ({ wind }) => ({ ...wind, color: '#e8eef0' }))
      return
    }
    if (all.length === 0 || mx < 1e-9) { arrowsRef.current = []; maxSpdRef.current = 0; return }
    if (modelGridColumns) {
      arrowsRef.current = all.map(e => ({ ...e, color: '#e8eef0' }))
      return
    }
    maxSpdRef.current = mx
    const bins = new Map<string, E>()
    for (const e of all) {
      const k = `${Math.round(e.lon / 2) * 2},${Math.round(e.lat / 2) * 2}`
      const p = bins.get(k); if (!p) bins.set(k, e)
      else if (e.u * e.u + e.v * e.v > p.u * p.u + p.v * p.v) bins.set(k, e)
    }
    const out: typeof arrowsRef.current = []
    for (let lat = -90 + GRID_STEP; lat < 90; lat += GRID_STEP)
      for (let lon = -180 + GRID_STEP; lon < 180; lon += GRID_STEP) {
        const e = bins.get(`${Math.round(lon / 2) * 2},${Math.round(lat / 2) * 2}`)
        if (!e) continue
        if (Math.sqrt(e.u * e.u + e.v * e.v) < 1e-9) continue
        out.push({ lon: e.lon, lat: e.lat, u: e.u, v: e.v, color: deviation ? devColor(e.tC) : tempColor(e.tC) })
      }
    arrowsRef.current = out
  }, [voronoiCells, enabled, monthlyWindEast, monthlyWindNorth, month, months, deviation, modelGridColumns, fixedScale])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    const project = projectRef.current
    if (!canvas || !project) { rafRef.current = requestAnimationFrame(draw); return }
    const globe = flatViewport ? null : document.querySelector('canvas[data-engine]')?.getBoundingClientRect()
    const viewport = flatViewport ?? globe
    if (!viewport || viewport.width < 1 || viewport.height < 1) {
      rafRef.current = requestAnimationFrame(draw)
      return
    }
    const { width, height } = viewport
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const w = Math.round(width * dpr), h = Math.round(height * dpr)
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    if (globe) {
      canvas.style.left = globe.left + 'px'; canvas.style.top = globe.top + 'px'
      canvas.style.width = width + 'px'; canvas.style.height = height + 'px'
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) { rafRef.current = requestAnimationFrame(draw); return }
    ctx.setTransform(w / width, 0, 0, h / height, 0, 0)
    ctx.clearRect(0, 0, width, height)
    const spacing = fixedScale ? new WindArrowSpacing() : null
    const margin = flatViewport ? 80 : 50

    for (const a of arrowsRef.current) {
      const p = project(a.lon, a.lat)
      if (!p || p.edgeFade < 0.01) continue
      if (p.x < -margin || p.x > width + margin || p.y < -margin || p.y > height + margin) continue

      const spd = Math.sqrt(a.u * a.u + a.v * a.v)
      if (spd < 1e-9) continue
      const ud = a.u / spd; const vd = a.v / spd
      const dx = ud * p.ex + vd * p.nx
      const dy = ud * p.ey + vd * p.ny
      const dm = Math.sqrt(dx * dx + dy * dy)
      if (dm < 0.5) continue
      const sx = dx / dm; const sy = dy / dm

      const alpha = windOpacity * p.edgeFade
      if (spacing) {
        const reach = windArrowLength(spd)
        const half = reach * 0.5
        if (p.x < half || p.x > width - half || p.y < half || p.y > height - half) continue
        if (!reach || !spacing.accept(p.x, p.y, reach)) continue
        const x = p.x + sx * half, y = p.y + sy * half
        const baseX = x - sx * HEAD_DEPTH, baseY = y - sy * HEAD_DEPTH
        ctx.globalAlpha = alpha
        ctx.beginPath()
        ctx.moveTo(p.x - sx * half, p.y - sy * half)
        ctx.lineTo(x, y)
        ctx.lineTo(baseX - sy * HEAD_HALF_WIDTH, baseY + sx * HEAD_HALF_WIDTH)
        ctx.moveTo(x, y)
        ctx.lineTo(baseX + sy * HEAD_HALF_WIDTH, baseY - sx * HEAD_HALF_WIDTH)
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        ctx.strokeStyle = '#16202b'
        ctx.lineWidth = 3.8
        ctx.stroke()
        ctx.strokeStyle = a.color
        ctx.lineWidth = 1.8
        ctx.stroke()
        continue
      }
      ctx.globalAlpha = flatViewport ? alpha * 0.8 : alpha
      const relativeSpeed = Math.sqrt(Math.min(spd / (maxSpdRef.current || 1), 1))
      const len = flatViewport
        ? Math.min((1 + 8 * relativeSpeed) * p.zoomScale, 40)
        : (1.5 + 13.5 * relativeSpeed) * ARROW_SCALE * (p.zoomScale ?? 1)
      const tx = p.x + sx * len; const ty = p.y + sy * len
      const hl = len * 0.38

      ctx.strokeStyle = a.color; ctx.lineWidth = Math.max(flatViewport ? 0.8 : 1, len * 0.13); ctx.lineCap = 'round'
      ctx.beginPath()
      ctx.moveTo(p.x - sx * len * 0.3, p.y - sy * len * 0.3)
      ctx.lineTo(tx - sx * hl * 0.5, ty - sy * hl * 0.5)
      ctx.stroke()

      if (flatViewport) ctx.globalAlpha = alpha * 0.85
      ctx.fillStyle = a.color
      const ha = Math.atan2(sy, sx)
      ctx.beginPath(); ctx.moveTo(tx, ty)
      ctx.lineTo(tx - Math.cos(ha - 0.45) * hl, ty - Math.sin(ha - 0.45) * hl)
      ctx.lineTo(tx - Math.cos(ha + 0.45) * hl, ty - Math.sin(ha + 0.45) * hl)
      ctx.closePath(); ctx.fill()
    }
    rafRef.current = requestAnimationFrame(draw)
  }, [windOpacity, projectRef, flatViewport, fixedScale])

  useEffect(() => {
    if (!enabled) return
    rafRef.current = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(rafRef.current)
  }, [draw, enabled])
  if (!enabled) return null
  if (flatViewport) {
    if (flatViewport.width < 1 || flatViewport.height < 1) return null
    return <canvas ref={canvasRef} className="pointer-events-none absolute inset-0 z-[9]"
      style={{ width: flatViewport.width, height: flatViewport.height }} />
  }
  return <canvas ref={canvasRef} className="pointer-events-none" style={{ position: 'fixed', zIndex: 10, left: 0, top: 0 }} />
}
