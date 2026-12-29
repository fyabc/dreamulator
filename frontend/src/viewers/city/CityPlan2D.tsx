/** Demand-rendered city plan. Only a new plan rebuilds the GPU scene. */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { WebGLRenderer } from 'three'
import type { CityPlan } from '../../api/city'
import type { RegionGround } from '../packs/regionGround'
import { cityTerrain } from './cityTerrain'
import { cityPlanBounds, fitCityViewport, type CityLayerVisibility } from './cityMapRenderer'
import { createCityScene } from './cityScene'
import { moveCityViewport } from './cityViewport'

interface Props {
  plan: CityPlan
  terrain?: RegionGround
  layers: CityLayerVisibility
  resetToken?: number
  className?: string
}

export default function CityPlan2D({ plan, terrain, layers, resetToken = 0, className }: Props) {
  const { t } = useTranslation('map')
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const layersRef = useRef(layers)
  const backdrop = useRef<ReturnType<typeof cityTerrain>>(undefined)
  const controls = useRef<{ refresh: () => void; reset: () => void } | null>(null)
  const [error, setError] = useState<'webglRequired' | 'contextLost' | null>(null)

  useEffect(() => {
    layersRef.current = layers
    controls.current?.refresh()
  }, [layers])

  useEffect(() => { controls.current?.reset() }, [resetToken])

  useEffect(() => {
    backdrop.current = terrain && cityTerrain(plan, terrain)
    controls.current?.refresh()
    return () => { backdrop.current?.dispose(); backdrop.current = undefined }
  }, [plan, terrain])

  useEffect(() => {
    const canvas = canvasRef.current!
    const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, depth: false })
    if (!gl) {
      setError('webglRequired')
      return
    }
    setError(null)
    const renderer = new WebGLRenderer({ canvas, context: gl })
    const bounds = cityPlanBounds(plan)
    let width = canvas.clientWidth
    let height = canvas.clientHeight
    let view = fitCityViewport(bounds, width, height)
    let fitted = true
    let scene: ReturnType<typeof createCityScene> | undefined
    let frame = 0

    const refresh = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (!width || !height || gl.isContextLost()) return
        scene ??= createCityScene(plan)
        scene.draw(renderer, view, width, height, layersRef.current, backdrop.current)
      })
    }
    function reset() {
      fitted = true
      view = fitCityViewport(bounds, width, height)
      refresh()
    }
    function resize() {
      width = canvas.clientWidth
      height = canvas.clientHeight
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
      renderer.setSize(width, height, false)
      if (fitted) reset()
      else refresh()
    }
    controls.current = { refresh, reset }
    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    resize()

    // A single pointer pans. A second pointer zooms about the moving midpoint.
    const pointers = new Map<number, PointerEvent>()
    function down(event: PointerEvent) {
      if (event.button !== 0 || pointers.size >= 2) return
      canvas.setPointerCapture(event.pointerId)
      pointers.set(event.pointerId, event)
    }
    function move(event: PointerEvent) {
      const previous = pointers.get(event.pointerId)
      if (!previous) return
      pointers.set(event.pointerId, event)
      fitted = false
      const dx = event.clientX - previous.clientX
      const dy = event.clientY - previous.clientY
      if (pointers.size === 1) {
        view = moveCityViewport(view, dx, dy)
      } else {
        const other = [...pointers.values()].find(p => p.pointerId !== event.pointerId)!
        const distance = (p: PointerEvent) => Math.max(1, Math.hypot(p.clientX - other.clientX, p.clientY - other.clientY))
        const rect = canvas.getBoundingClientRect()
        const mx = (previous.clientX + other.clientX - width) / 2 - rect.left
        const my = (previous.clientY + other.clientY - height) / 2 - rect.top
        view = moveCityViewport(view, dx / 2, dy / 2, distance(event) / distance(previous), mx, my)
      }
      refresh()
    }
    function end(event: PointerEvent) {
      pointers.delete(event.pointerId)
    }
    function wheel(event: WheelEvent) {
      event.preventDefault()
      fitted = false
      const rect = canvas.getBoundingClientRect()
      const factor = Math.max(0.25, Math.min(8, Math.exp(-event.deltaY * 0.0012)))
      view = moveCityViewport(view, 0, 0, factor,
        event.clientX - rect.left - width / 2, event.clientY - rect.top - height / 2)
      refresh()
    }
    function lost(event: Event) {
      event.preventDefault()
      setError('contextLost')
    }
    function restored() {
      setError(null)
      refresh()
    }

    canvas.addEventListener('pointerdown', down)
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerup', end)
    canvas.addEventListener('pointercancel', end)
    canvas.addEventListener('lostpointercapture', end)
    canvas.addEventListener('wheel', wheel, { passive: false })
    canvas.addEventListener('webglcontextlost', lost)
    canvas.addEventListener('webglcontextrestored', restored)
    return () => {
      controls.current = null
      cancelAnimationFrame(frame)
      observer.disconnect()
      canvas.removeEventListener('pointerdown', down)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerup', end)
      canvas.removeEventListener('pointercancel', end)
      canvas.removeEventListener('lostpointercapture', end)
      canvas.removeEventListener('wheel', wheel)
      canvas.removeEventListener('webglcontextlost', lost)
      canvas.removeEventListener('webglcontextrestored', restored)
      scene?.dispose()
      renderer.dispose()
    }
  }, [plan])

  return (
    <div className={className ?? 'relative h-full w-full'} data-testid="city-plan-2d">
      <canvas ref={canvasRef} className="block h-full w-full cursor-grab touch-none active:cursor-grabbing" />
      {error && (
        <p role="status" className="absolute inset-0 grid place-items-center bg-space-bg p-6 text-gray-300">
          {t(`city.${error}`)}
        </p>
      )}
    </div>
  )
}
