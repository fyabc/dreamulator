import { useEffect, useRef, type RefObject } from 'react'
import type { PointProjector, VoronoiCell } from '../../viewers/map/types'
import { plateColors } from '../../viewers/map/plateColors'
import { plateArrows, plateSamples, type movingPlates } from '../../viewers/map/plateMotion'

export type PlatePoles = ReturnType<typeof movingPlates>

export default function PlateMotionArrows({ cells, poles, projectRef }: {
  cells: VoronoiCell[]
  poles: PlatePoles
  projectRef: RefObject<PointProjector | null>
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    const samples = plateSamples(cells, poles)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    if (!samples.size) return
    const colors = plateColors(cells)
    const anchors = new Map<string, VoronoiCell>()
    let epoch: number | undefined
    let frame: number
    const draw = () => {
      frame = requestAnimationFrame(draw)
      const project = projectRef.current
      if (!project || project.epoch === epoch) return
      epoch = project.epoch
      const w = canvas.clientWidth, h = canvas.clientHeight
      const scale = Math.min(2, window.devicePixelRatio)
      if (canvas.width !== Math.round(w * scale)) canvas.width = Math.round(w * scale)
      if (canvas.height !== Math.round(h * scale)) canvas.height = Math.round(h * scale)
      ctx.setTransform(scale, 0, 0, scale, 0, 0)
      ctx.clearRect(0, 0, w, h)
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      for (const { id, x, y, angle, length } of plateArrows(samples, poles, project, w, h, anchors)) {
        ctx.save()
        ctx.translate(x, y)
        ctx.rotate(angle)
        const end = length / 2, head = Math.min(9, length / 3)
        ctx.beginPath()
        ctx.moveTo(-end, 0)
        ctx.lineTo(end, 0)
        ctx.moveTo(end - head, -head * 0.75)
        ctx.lineTo(end, 0)
        ctx.lineTo(end - head, head * 0.75)
        // The thin outer rim stays visible over dark water, the keyline over light land.
        ctx.strokeStyle = 'rgba(248, 251, 255, .85)'
        ctx.lineWidth = 9
        ctx.stroke()
        ctx.strokeStyle = '#0b1827'
        ctx.lineWidth = 7
        ctx.stroke()
        ctx.strokeStyle = colors.get(id)!
        ctx.lineWidth = 4
        ctx.stroke()
        ctx.restore()
      }
    }
    const resize = new ResizeObserver(() => { epoch = undefined })
    resize.observe(canvas)
    draw()
    return () => { cancelAnimationFrame(frame); resize.disconnect() }
  }, [cells, poles, projectRef])

  return <canvas ref={ref} data-overlay="plate-motion" aria-hidden="true"
    className="absolute inset-0 w-full h-full pointer-events-none" />
}
