import { useEffect, useRef, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { drawRivers, nearestRiver, riverDetail, riverPaths, type Reach } from '../../viewers/map/globalRivers'
import type { GlobalWater } from '../../viewers/map/globalWater'
import type { PointProjector } from '../../viewers/map/types'

export default function RiverOverlay({ scene, projectRef, wrap = 0 }: {
  scene: GlobalWater
  projectRef: RefObject<PointProjector | null>
  wrap?: number
}) {
  const { t, i18n } = useTranslation('map')
  const canvas = useRef<HTMLCanvasElement>(null)
  const focus = useRef<SVGPathElement>(null)
  const label = useRef<HTMLDivElement>(null)
  const { rivers, opacity, riverColor } = scene
  // Keep just the current network across pans. Both projectors report CSS pixels.
  const plan = useRef<{ data: typeof rivers; detail: ReturnType<typeof riverDetail>; paths: ReturnType<typeof riverPaths> } | null>(null)
  useEffect(() => {
    const el = canvas.current, tooltip = label.current, highlight = focus.current
    const view = el?.parentElement
    if (!rivers) plan.current = null
    if (!rivers || !el || !view || !tooltip || !highlight) return
    const format = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
    let lines: Reach[] = [], epoch: number | undefined, frame = 0, selected = -1
    const clear = () => {
      selected = -1
      highlight.removeAttribute('d')
      tooltip.hidden = true
    }
    const move = (e: PointerEvent) => {
      if (e.buttons || e.pointerType === 'touch') return clear()
      const box = el.getBoundingClientRect()
      const x = e.clientX - box.left, y = e.clientY - box.top
      const hit = nearestRiver(lines, x, y)
      if (!hit) return clear()
      if (selected !== hit.path) {
        selected = hit.path
        highlight.setAttribute('d', lines.filter(s => s.path === selected)
          .map(s => `M${s.x} ${s.y}L${s.u} ${s.v}`).join(''))
      }
      tooltip.textContent = t(rivers.regime[hit.id] ? 'globalWater.seasonal' : 'globalWater.perennial') +
        ' · ' + t('globalWater.discharge', { flow: format.format(rivers.flow[hit.id]) })
      tooltip.hidden = false
      tooltip.style.left = Math.max(4, Math.min(x+12, box.width-tooltip.offsetWidth-4)) + 'px'
      tooltip.style.top = (y < 50 ? y+16 : y-40) + 'px'
    }
    const render = () => {
      frame = requestAnimationFrame(render)
      const project = projectRef.current
      if (!project || epoch === project.epoch) return
      epoch = project.epoch
      clear()
      const { width, height } = el.getBoundingClientRect()
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      if (el.width !== Math.round(width*dpr)) el.width = Math.round(width*dpr)
      if (el.height !== Math.round(height*dpr)) el.height = Math.round(height*dpr)
      const ctx = el.getContext('2d')!
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)
      const scale = project.pixelsPerRadian ?? wrap / (2 * Math.PI)
      const detail = riverDetail(scale)
      if (plan.current?.data !== rivers || plan.current.detail !== detail) {
        plan.current = { data: rivers, detail, paths: riverPaths(rivers, detail) }
      }
      lines = drawRivers(ctx, rivers, plan.current.paths, project, width, height, wrap, scale, riverColor)
    }
    const resize = new ResizeObserver(() => { epoch = undefined })
    resize.observe(el)
    view.addEventListener('pointermove', move)
    view.addEventListener('pointerleave', clear)
    view.addEventListener('pointerdown', clear)
    frame = requestAnimationFrame(render)
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      view.removeEventListener('pointermove', move)
      view.removeEventListener('pointerleave', clear)
      view.removeEventListener('pointerdown', clear)
      clear()
    }
  }, [rivers, riverColor, projectRef, wrap, t, i18n.language])

  return <>
    {rivers && <>
      <canvas ref={canvas} data-overlay="rivers" style={{ opacity }} className="pointer-events-none absolute inset-0 w-full h-full" />
      <svg className="pointer-events-none absolute inset-0 w-full h-full" aria-hidden="true">
        <path ref={focus} fill="none" stroke="#fff5af" strokeWidth="3" strokeLinecap="round" />
      </svg>
      <div ref={label} hidden role="tooltip" className="pointer-events-none absolute z-30 rounded-md bg-slate-950/95 px-3 py-2 text-xs text-sky-100 shadow-lg" />
    </>}
    {(scene.loading || scene.error) && <div role="status" className="absolute z-20 top-12 left-1/2 -translate-x-1/2 bg-slate-900/90 text-xs rounded px-3 py-2">
      {t(scene.loading ? 'globalWater.loading' : 'globalWater.error')}
      {!scene.loading && <button className="ml-2 text-neon-cyan" onClick={() => void scene.retry()}>{t('globalWater.retry')}</button>}
    </div>}
  </>
}
