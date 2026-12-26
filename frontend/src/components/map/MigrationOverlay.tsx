import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { PointProjector } from '../../viewers/map/types'
import { letters, palette, type MigrationScene } from '../../viewers/map/migrationDisplay'

function paths({ cells, result, scenario, target }: Pick<MigrationScene, 'cells' | 'result' | 'scenario' | 'target'>) {
  const { order, prev, owner } = result
  const tips = new Map<number, number>()
  const overseas = new Uint8Array(owner.length)
  // Keep a few fixed paths per source. Moving the time slider only reveals a
  // prefix, so a growing front never replaces a path with an unrelated one.
  if (target != null) {
    if (owner[target] >= 0) tips.set(0, target)
  } else for (const id of order) {
    const source = cells[scenario.origins[owner[id]].id], c = cells[id]
    const dx = ((c.lon - source.lon + 540) % 360 - 180) * Math.cos(source.lat * Math.PI / 180)
    const angle = Math.atan2(c.lat - source.lat, dx)
    const sector = (Math.round(angle * 2 / Math.PI) + 4) % 4
    overseas[id] = result.sea[id] || overseas[prev[id]] || 0
    // Preserve four local branches even when all transoceanic routes
    // funnel through the same strait. Show the last overseas branch too.
    tips.set(owner[id] * 5 + (overseas[id] ? 4 : sector), id)
  }
  return Array.from(tips.values(), tip => {
    const path: number[] = []
    for (let j = tip; j >= 0; j = prev[j]) path.push(j)
    return path.reverse()
  })
}

function draw(canvas: HTMLCanvasElement, project: PointProjector, scene: MigrationScene, tracks: number[][]) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const w = canvas.clientWidth, h = canvas.clientHeight, scale = Math.min(2, window.devicePixelRatio)
  if (canvas.width !== Math.round(w * scale)) canvas.width = Math.round(w * scale)
  if (canvas.height !== Math.round(h * scale)) canvas.height = Math.round(h * scale)
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.clearRect(0, 0, w, h)
  ctx.lineCap = ctx.lineJoin = 'round'
  const { cells, result, target, scenario, time } = scene
  const point = (id: number) => {
    const p = { x: 0, y: 0, edgeFade: 1 }
    return project(cells[id].lon, cells[id].lat, p) ? p : null
  }
  const ink = '#0b1928'
  const drawn = new Set<number>()
  for (const path of tracks) {
    let a = point(path[0]), length = 0
    for (const id of path.slice(1)) {
      if (result.year[id] > time.value) break
      const b = point(id)
      if (a && b && Math.abs(b.x - a.x) < w / 2 && !drawn.has(id)) {
        drawn.add(id)
        const dx = b.x - a.x, dy = b.y - a.y
        const d = Math.hypot(dx, dy)
        length += d
        ctx.save()
        ctx.translate(a.x, a.y)
        ctx.rotate(Math.atan2(dy, dx))
        ctx.globalAlpha = Math.min(a.edgeFade, b.edgeFade)
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.lineTo(d, 0)
        if (result.sea[id]) ctx.setLineDash([4, 4])
        ctx.strokeStyle = ink
        ctx.lineWidth = target != null ? 5 : 3.5
        ctx.stroke()
        ctx.strokeStyle = result.sea[id] ? '#82edff' : '#fff9e8'
        ctx.lineWidth = target != null ? 2.5 : 1.6
        ctx.stroke()
        if (length > 65 || (result.sea[id] && d > 12)) {
          ctx.setLineDash([])
          ctx.beginPath()
          ctx.moveTo(d - 8, -4)
          ctx.lineTo(d, 0)
          ctx.lineTo(d - 8, 4)
          ctx.closePath()
          ctx.strokeStyle = ink
          ctx.lineWidth = 2
          ctx.stroke()
          ctx.fillStyle = '#fff'
          ctx.fill()
          length = 0
        }
        ctx.restore()
      }
      a = b
    }
  }
  const mark = (id: number, label: string, color: string) => {
    const p = point(id)
    if (!p) return
    ctx.beginPath()
    ctx.arc(p.x, p.y, 10, 0, Math.PI * 2)
    ctx.fillStyle = ink
    ctx.fill()
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.stroke()
    ctx.fillStyle = color
    ctx.font = 'bold 12px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText(label, p.x, p.y + 4)
  }
  scenario.origins.forEach(({ id, year }, i) => mark(id, letters[i], year > time.value ? '#a2aab4' : palette[i]))
  if (target != null) mark(target, '◎', '#fff')
}

export default function MigrationOverlay({ scene, projectRef }: {
  scene: MigrationScene; projectRef: RefObject<PointProjector | null>
}) {
  const { t } = useTranslation('map')
  const canvas = useRef<HTMLCanvasElement>(null)
  const { result, time, end, target, picking, scenario, cells } = scene
  const [year, setYear] = useState(Math.floor(Math.min(end, time.value)))
  const [playing, play] = useState(scene.clean)
  const tracks = useMemo(() => paths({ cells, result, scenario, target }), [cells, result, scenario, target])
  useEffect(() => {
    const el = canvas.current
    if (!el) return
    let frame = 0, epoch: number | undefined, prior = -1, last = performance.now()
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      if (playing && !picking) {
        time.value = Math.min(end, time.value + Math.min(100, now - last) * end / 28000)
        setYear(Math.floor(time.value))
        if (time.value >= end) play(false)
      }
      last = now
      const project = projectRef.current
      if (!project || (epoch === project.epoch && prior === time.value)) return
      epoch = project.epoch
      prior = time.value
      draw(el, project, scene, tracks)
    }
    const resize = new ResizeObserver(() => { epoch = undefined })
    resize.observe(el)
    frame = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(frame); resize.disconnect() }
  }, [scene, time, end, picking, playing, projectRef, tracks])

  let lo = 0, hi = result.order.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (result.year[result.order[mid]] <= year) lo = mid + 1
    else hi = mid
  }
  const rangeKm = Math.max(0, ...scenario.stages.filter(s => s.year <= year).map(s => s.rangeKm))
  const seek = (v: number) => { time.value = v; setYear(v) }
  return <>
    <canvas ref={canvas} data-overlay="migration" className="absolute inset-0 w-full h-full pointer-events-none" />
    {!scene.clean && <div data-migration-clock="" className="absolute bottom-14 lg:bottom-auto lg:top-3 z-20 left-1/2 -translate-x-1/2 w-[min(90%,420px)] rounded-xl bg-slate-950/90 border border-slate-600 px-3 py-2 text-xs text-white shadow-lg tabular-nums"
      onMouseDown={e => e.stopPropagation()} onMouseMove={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
      onDoubleClick={e => e.stopPropagation()} onTouchStart={e => e.stopPropagation()} onTouchMove={e => e.stopPropagation()}>
      <div className="flex justify-between items-center gap-1 flex-wrap">
        <strong className="text-teal-200">{t('migration.year', { year: year.toLocaleString() })}</strong>
        <span>{t('migration.area', { share: ((result.covered[lo - 1] ?? 0) * 100).toFixed(1) })}</span>
        <span className="text-cyan-200">{rangeKm ? t('migration.range', { rangeKm }) : t('migration.land')}</span>
      </div>
      <div className="flex items-center gap-3 mt-1">
        <button onClick={() => { play(false); seek(0) }}>{t('migration.begin')}</button>
        <button className="py-1" disabled={!!picking} onClick={() => {
          if (year >= end) seek(0)
          play(!playing)
        }}>
          {playing ? t('migration.pause') : t('migration.play')}
        </button>
        <input className="accent-teal-300 flex-1 min-w-0" aria-label={t('migration.time')} type="range" min={0} max={end}
          value={year} onChange={e => { play(false); seek(+e.target.value) }} />
        <button onClick={() => { play(false); seek(end) }}>{t('migration.end')}</button>
      </div>
      {picking ? <div className="flex justify-between text-amber-200">
        {t(scene.notice ? 'migration.invalid' : picking === 'target' ? 'migration.pickTarget' : 'migration.pickOrigin')}
        <button onClick={scene.cancel}>{t('migration.cancel')}</button>
      </div> : target != null && <div className="text-teal-200">{target} · {result.owner[target] < 0 ? t('migration.unreachable')
        : t('migration.arrival', { source: letters[result.owner[target]], year: Math.ceil(result.year[target]).toLocaleString(),
          hops: tracks[0]?.filter(id => result.sea[id]).length })}</div>}
    </div>}
  </>
}
