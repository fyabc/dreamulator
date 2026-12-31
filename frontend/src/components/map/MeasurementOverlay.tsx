import { useLayoutEffect, useRef, type RefObject, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { PointProjector } from '../../viewers/map/types'
import type { LonLat } from '../../viewers/map/utils/mapCoords'
import type { Measurement } from '../../viewers/map/useMeasurement'
import { arcPoints } from '../../viewers/map/measurement'

type Drag = { index: number; x: number; y: number; point?: LonLat }

export function MeasurementOverlay({ tool, projectRef, wrap }: {
  tool: Measurement; projectRef: RefObject<PointProjector | null>; wrap?: number
}) {
  const { t } = useTranslation('map')
  const container = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const { path, result } = tool
  useLayoutEffect(() => {
    const root = container.current
    if (!root || !path) return
    const canvas = root.querySelector('canvas')!
    const ctx = canvas.getContext('2d')!
    const handles = root.querySelectorAll('button')
    let frame = 0, epoch: number | undefined, previous: LonLat | undefined
    const closed = path.mode === 'area'
    const chain = closed ? [...path.points, path.points[0]] : path.points
    const arcs = chain.slice(1).map((end, i) => arcPoints(chain[i], end))
    const draw = () => {
      frame = requestAnimationFrame(draw)
      const project = projectRef.current
      const moving = drag.current?.point
      if (!project || (epoch === project.epoch && moving === previous)) return
      epoch = project.epoch
      previous = moving
      const w = root.clientWidth, h = root.clientHeight
      const scale = Math.min(devicePixelRatio, 2)
      if (canvas.width !== Math.round(w * scale) || canvas.height !== Math.round(h * scale)) {
        canvas.width = Math.round(w * scale)
        canvas.height = Math.round(h * scale)
      }
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, h)
      const points = path.points.slice()
      if (moving && drag.current) points[drag.current.index] = moving
      const out = { x: 0, y: 0, edgeFade: 1 }
      points.forEach(({ lon, lat }, i) => {
        const style = handles[i].style
        style.visibility = project(lon, lat, out) ? 'visible' : 'hidden'
        style.transform = 'translate(' + (out.x - 14) + 'px,' + (out.y - 14) + 'px)'
      })
      if (closed) points.push(points[0])
      const line = new Path2D()
      let x: number | undefined, startX: number | undefined
      let whole = closed && !result?.error && !moving
      for (let i = 1; i < points.length; i++) {
        const arc = moving && (points[i-1] === moving || points[i] === moving)
          ? arcPoints(points[i-1], points[i]) : arcs[i-1]
        if (!arc.length) { x = undefined; whole = false }
        for (const point of arc) {
          if (!project(point.lon, point.lat, out)) {
            x = undefined
            whole = false
            continue
          }
          // Unwrap each successive sample, then repeat the path across the flat seam.
          const next: number = wrap && x != null ? out.x + wrap * Math.round((x - out.x) / wrap) : out.x
          if (x == null || (wrap && Math.abs(next - x) > wrap * 0.4)) {
            if (x != null) whole = false
            line.moveTo(next, out.y)
          } else line.lineTo(next, out.y)
          startX ??= next
          x = next
        }
      }
      ctx.lineJoin = ctx.lineCap = 'round'
      for (const offset of wrap ? [-wrap, 0, wrap] : [0]) {
        ctx.save()
        ctx.translate(offset, 0)
        // Never draw a straight closing chord over the limb or a polar cap.
        if (whole && x != null && startX != null && Math.abs(startX - x) < 1) {
          ctx.fillStyle = '#ffd67938'
          ctx.fill(line)
        }
        ctx.strokeStyle = '#141e29df'
        ctx.lineWidth = 5
        ctx.stroke(line)
        ctx.strokeStyle = result?.error ? '#ff9259' : '#ffdf89'
        ctx.lineWidth = 2.75
        ctx.stroke(line)
        ctx.restore()
      }
    }
    draw()
    return () => cancelAnimationFrame(frame)
  }, [projectRef, path, result, wrap])

  function move(event: PointerEvent<HTMLButtonElement>) {
    const d = drag.current
    if (!d || !event.currentTarget.hasPointerCapture(event.pointerId)) return
    if (!d.point && Math.hypot(event.clientX - d.x, event.clientY - d.y) < 4) return
    const rect = container.current!.getBoundingClientRect()
    const point = projectRef.current?.unproject?.(event.clientX - rect.left, event.clientY - rect.top)
    if (point) d.point = point
  }

  if (!path) return null
  return <div ref={container} className="measure-overlay"
    onMouseDown={e => e.stopPropagation()} onMouseMove={e => e.stopPropagation()}
    onTouchStart={e => e.stopPropagation()} onTouchMove={e => e.stopPropagation()} onTouchEnd={e => e.stopPropagation()}
    onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
    <canvas className="absolute inset-0 size-full" />
    {path.points.map((_, index) => <button key={index} type="button"
      aria-label={t('measure.vertex', { n: index + 1 })}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { index, x: event.clientX, y: event.clientY }
      }}
      onPointerMove={move}
      onPointerCancel={() => { drag.current = null }}
      onPointerUp={event => {
        const d = drag.current
        if (!d || !event.currentTarget.hasPointerCapture(event.pointerId)) return
        move(event)
        drag.current = null
        if (d.point) tool.move(index, d.point)
        else if (index === 0) tool.finish('area')
      }}
      onClick={event => { if (!index && !event.detail) tool.finish('area') }}>
      <span>{index + 1}</span>
    </button>)}
  </div>
}
