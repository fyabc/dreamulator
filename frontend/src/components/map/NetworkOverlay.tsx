import { useEffect, useRef, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { paintNetwork, type RoadDetail } from '../../viewers/map/civilizationLines'
import type { PointProjector } from '../../viewers/map/types'
import type { useNetwork } from '../../viewers/map/useSettlements'

export type NetworkScene = ReturnType<typeof useNetwork>

export default function NetworkOverlay({ scene, projectRef, wrap = 0, detail }: {
  scene: NetworkScene
  projectRef: RefObject<PointProjector | null>
  wrap?: number
  detail: RoadDetail
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const { t } = useTranslation('map')
  const { shipping, seaAlpha, roads, districts, roadAlpha, districtAlpha } = scene
  useEffect(() => {
    const el = canvas.current
    if (!el) return
    if (!shipping && !roads && !districts) {
      // A new branch or a slow layer switch can leave this canvas mounted.
      el.getContext('2d')?.clearRect(0, 0, el.width, el.height)
      return
    }
    let id = 0, epoch: number | undefined
    const tick = () => {
      id = requestAnimationFrame(tick)
      const project = projectRef.current
      if (!project || project.epoch === epoch) return
      epoch = project.epoch
      const { width, height } = el.getBoundingClientRect()
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      const w = Math.round(width * dpr), h = Math.round(height * dpr)
      if (el.width !== w) el.width = w
      if (el.height !== h) el.height = h
      const ctx = el.getContext('2d')!
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)
      if (districts) {
        ctx.globalAlpha = districtAlpha
        paintNetwork(ctx, districts, project, width, height, wrap, detail)
      }
      if (shipping) {
        ctx.globalAlpha = seaAlpha
        paintNetwork(ctx, shipping, project, width, height, wrap, detail)
      }
      if (roads) {
        ctx.globalAlpha = roadAlpha
        paintNetwork(ctx, roads, project, width, height, wrap, detail)
      }
    }
    const resize = new ResizeObserver(() => { epoch = undefined })
    resize.observe(el)
    id = requestAnimationFrame(tick)
    return () => { cancelAnimationFrame(id); resize.disconnect() }
  }, [shipping, seaAlpha, roads, districts, roadAlpha, districtAlpha, projectRef, wrap, detail])
  return <>
    <canvas ref={canvas} data-overlay="network" className="absolute inset-0 w-full h-full pointer-events-none" />
    {(scene.error || scene.loading) && <span role="status" className="absolute top-12 left-1/2 -translate-x-1/2 bg-slate-900/90 text-xs rounded px-3 py-2">
      {t(scene.error ? 'settlement.networkMissing' : 'settlement.networkLoading')}
    </span>}
  </>
}
