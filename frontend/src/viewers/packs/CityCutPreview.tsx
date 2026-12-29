import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { CityPoint } from '../../api/city'
import { cityCentre, type CityCut } from './minecraftExport'

interface Props {
  cut: CityCut
  size: number
  east: number
  north: number
  move: (east: number, north: number) => void
  disabled: boolean
}

export default function CityCutPreview({ cut, size, east, north, move, disabled }: Props) {
  const { t } = useTranslation('map')
  const canvas = useRef<HTMLCanvasElement>(null)
  const { plan } = cut
  const area = useMemo(() => {
    const points = plan.buildings.flatMap(b => b.footprint)
    const extent = (axis: number) => points.reduce((s,p) => Math.max(s, Math.abs(p[axis])), 0)
    return Math.max(640, extent(0) / 2 + 65, extent(1) + 65)
  }, [plan])
  const cols = area*4, rows = area*2
  useEffect(() => {
    const ctx = canvas.current?.getContext('2d')
    if (!ctx) return
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = '#354d44'
    ctx.fillRect(0,0,1200,600)
    const scale = 1200 / cols
    ctx.setTransform(scale,0,0,-scale,600,300)
    function path(pts: CityPoint[]) {
      for (let i=0;i<pts.length;i++) {
        const [x,y] = pts[i]
        if (!i) ctx!.moveTo(x,y)
        else ctx!.lineTo(x,y)
      }
    }
    ctx.fillStyle = ctx.strokeStyle = '#468aac'
    for (const body of [plan.hydrology.ocean, plan.hydrology.lakes]) {
      for (const poly of body?.polygons ?? []) {
        ctx.beginPath()
        path(poly.exterior)
        poly.holes.forEach(path)
        ctx.fill('evenodd')
      }
    }
    for (const river of plan.hydrology.rivers) {
      ctx.beginPath()
      path(river.points_m)
      ctx.lineWidth = Math.max(4,river.width_m[0] || 0)
      ctx.stroke()
    }
    ctx.strokeStyle = '#adaca0'
    for (const street of plan.streets.lines) {
      ctx.beginPath()
      path(street.points)
      ctx.lineWidth = street.width_m
      ctx.stroke()
    }
    ctx.fillStyle = '#e0ae88'
    for (const building of plan.buildings) {
      ctx.beginPath()
      path(building.footprint)
      ctx.fill()
    }
  }, [plan, cols])
  const select = (x: number, y: number) => {
    const next = cityCentre(cut, size, Math.max((size-cols)/2, Math.min((cols-size)/2,x)),
      Math.max((size-rows)/2, Math.min((rows-size)/2,y)))
    if (next && !disabled) move(next.east,next.north)
  }
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    select(((e.clientX-rect.left)/rect.width-.5)*cols, (.5-(e.clientY-rect.top)/rect.height)*rows)
  }
  return <>
    <div className="relative overflow-hidden rounded-lg ring-1 ring-white/10 focus-within:ring-neon-cyan">
      <canvas className="block w-full touch-none cursor-crosshair outline-none" width={1200} height={600}
        tabIndex={disabled ? -1 : 0} ref={canvas} data-testid="mc-cut" aria-label={t('minecraft.pick')}
        onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); point(e) }}
        onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) point(e) }}
        onKeyDown={e => {
          const step = e.shiftKey ? 64 : 16
          const dx = Number(e.key === 'ArrowRight') - Number(e.key === 'ArrowLeft')
          const dy = Number(e.key === 'ArrowUp') - Number(e.key === 'ArrowDown')
          if (dx || dy) { e.preventDefault(); select(east+dx*step,north+dy*step) }
        }} />
      <div className="pointer-events-none absolute border-2 border-neon-cyan shadow-[0_0_0_1500px_rgba(4,14,24,.54)]"
        style={{ width: size/cols*100+'%', height: size/rows*100+'%',
          left: (50+(east-size/2)/cols*100)+'%', top: (50-(north+size/2)/rows*100)+'%' }} />
    </div>
    <div className="flex items-center justify-between gap-2 text-xs text-space-muted">
      <span>{t('minecraft.pick')}</span>
      <button type="button" disabled={disabled} className="shrink-0 py-2 text-neon-cyan" onClick={() => select(0,0)}>{t('minecraft.recenter')}</button>
    </div>
  </>
}
