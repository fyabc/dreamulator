import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SettlementDocument, SettlementFunction, SettlementRecord } from '../../api/settlements'
import { settlementDisplayTier, settlementDisplayName } from '../../api/settlements'
import type { PointProjector } from '../../viewers/map/types'
import {
  labelMeasure, nearestSettlementMarker, type SettlementLabel,
  placeSettlementLabels,
  projectGlobeSettlementMarkers,
  settlementLabelLimitForGlobeDistance,
  settlementLabelMarkers,
  settlementLabelRankForGlobeDistance,
  settlementMarkerPolygon,
  type ProjectedSettlementMarker,
} from '../../viewers/map/settlementLayer'

interface GlobeSettlementOverlayProps {
  projectRef: React.MutableRefObject<PointProjector | null>
  document: SettlementDocument | null | undefined
  opacity: number
  /** Current camera distance in planet radii; page state starts at 1 before the first poll. */
  distance: number
  selectedId: string | null
  /** Minimum tier rank selected by the layer filter (1 = village … 4 = metropolis). */
  minTierRank?: number
  /** Primary functions the layer filter allows; null means all. */
  functions?: readonly SettlementFunction[] | null
  labels?: boolean
  interactive: boolean
  onSelect?: (record: SettlementRecord | null) => void
  /** Fired when the settlement marker under the pointer changes. */
  onHoverChange?: (record: SettlementRecord | null) => void
}

interface HoverInfo {
  record: SettlementRecord
  clientX: number
  clientY: number
}

/** Visible R3F globe canvas (the page has mobile/desktop layouts, only one visible). */
function visibleGlobeCanvas(): HTMLCanvasElement | null {
  for (const candidate of document.querySelectorAll('canvas[data-engine]')) {
    const rect = candidate.getBoundingClientRect()
    if (rect.width > 1 && rect.height > 1) return candidate as HTMLCanvasElement
  }
  return null
}

export default function GlobeSettlementOverlay({
  projectRef,
  document: settlementDocument,
  opacity,
  distance,
  selectedId,
  minTierRank = 1,
  functions = null,
  labels = false,
  interactive,
  onSelect,
  onHoverChange,
}: GlobeSettlementOverlayProps) {
  const { t } = useTranslation('map')
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const measureName = useMemo(labelMeasure, [])
  const namesRef = useRef<SettlementLabel[]>([])
  const markersRef = useRef<ProjectedSettlementMarker[]>([])
  const sourceRef = useRef<HTMLCanvasElement | null>(null)
  const boundRef = useRef<{
    source: HTMLCanvasElement
    move: (event: PointerEvent) => void
    down: (event: PointerEvent) => void
    leave: () => void
    click: (event: MouseEvent) => void
  } | null>(null)
  const hoverIdRef = useRef<string | null>(null)
  const hoverRef = useRef<HoverInfo | null>(null)
  const [hover, setHover] = useState<HoverInfo | null>(null)
  const documentRef = useRef(settlementDocument)
  const opacityRef = useRef(opacity)
  const distanceRef = useRef(distance)
  const selectedIdRef = useRef(selectedId)
  const minTierRankRef = useRef(minTierRank)
  const functionsRef = useRef(functions)
  const labelsRef = useRef(labels)
  const interactiveRef = useRef(interactive)
  const onSelectRef = useRef(onSelect)
  const onHoverChangeRef = useRef(onHoverChange)
  documentRef.current = settlementDocument
  opacityRef.current = opacity
  distanceRef.current = distance
  selectedIdRef.current = selectedId
  minTierRankRef.current = minTierRank
  functionsRef.current = functions
  labelsRef.current = labels
  interactiveRef.current = interactive
  onSelectRef.current = onSelect
  onHoverChangeRef.current = onHoverChange
  hoverRef.current = hover
  const hoverId = hover?.record.id ?? null
  useEffect(() => {
    onHoverChangeRef.current?.(hoverRef.current?.record ?? null)
  }, [hoverId])
  useEffect(() => () => onHoverChangeRef.current?.(null), [])

  const clearHover = useCallback(() => {
    if (hoverIdRef.current === null && hoverRef.current === null) return
    hoverIdRef.current = null
    hoverRef.current = null
    setHover(null)
    if (sourceRef.current) sourceRef.current.style.cursor = ''
  }, [])

  const unbind = useCallback(() => {
    const bound = boundRef.current
    if (!bound) return
    bound.source.removeEventListener('pointermove', bound.move)
    bound.source.removeEventListener('pointerdown', bound.down)
    bound.source.removeEventListener('pointerleave', bound.leave)
    bound.source.removeEventListener('click', bound.click, true)
    bound.source.removeEventListener('dblclick', bound.click, true)
    boundRef.current = null
  }, [])

  const bindSource = useCallback((source: HTMLCanvasElement | null) => {
    if (boundRef.current?.source === source) return
    sourceRef.current = source
    unbind()
    if (!source || !interactiveRef.current) return
    let downAt: { x: number; y: number } | null = null
    let dragged = false
    const localPoint = (event: PointerEvent | MouseEvent) => {
      const rect = source.getBoundingClientRect()
      return { x: event.clientX - rect.left, y: event.clientY - rect.top }
    }
    const move = (event: PointerEvent) => {
      if (!interactiveRef.current) return
      if (event.buttons) {
        if (downAt && Math.hypot(event.clientX - downAt.x, event.clientY - downAt.y) > 6) dragged = true
        clearHover()
        return
      }
      const point = localPoint(event)
      const hit = nearestSettlementMarker(markersRef.current, point.x, point.y, 12, namesRef.current)
      if (!hit) {
        clearHover()
        return
      }
      if (hoverIdRef.current !== hit.record.id) {
        hoverIdRef.current = hit.record.id
        source.style.cursor = 'pointer'
      }
      const next = { record: hit.record, clientX: event.clientX, clientY: event.clientY }
      hoverRef.current = next
      setHover(next)
    }
    const down = (event: PointerEvent) => {
      dragged = !event.isPrimary
      downAt = { x: event.clientX, y: event.clientY }
    }
    const leave = () => clearHover()
    const click = (event: MouseEvent) => {
      if (!interactiveRef.current || event.ctrlKey || event.metaKey || opacityRef.current <= 0) return
      const start = downAt
      downAt = null
      if (dragged || (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6)) return
      const point = localPoint(event)
      const hit = nearestSettlementMarker(markersRef.current, point.x, point.y, 12, namesRef.current)
      if (!hit) {
        // Let the globe handle a tap on terrain after dismissing the marker.
        if (event.type === 'click' && selectedIdRef.current) onSelectRef.current?.(null)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (event.type === 'click') onSelectRef.current?.(hit.record)
    }
    source.addEventListener('pointermove', move)
    source.addEventListener('pointerdown', down)
    source.addEventListener('pointerleave', leave)
    // A marker owns the tap. Do not also select the underlying terrain cell.
    source.addEventListener('click', click, true)
    source.addEventListener('dblclick', click, true)
    boundRef.current = { source, move, down, leave, click }
  }, [clearHover, unbind])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const source = visibleGlobeCanvas()
    bindSource(source)
    if (!source) {
      canvas.style.display = 'none'
      markersRef.current = []
      namesRef.current = []
      return
    }
    canvas.style.display = 'block'
    const rect = source.getBoundingClientRect()
    const width = rect.width
    const height = rect.height
    if (width <= 0 || height <= 0) return
    canvas.style.left = `${rect.left}px`
    canvas.style.top = `${rect.top}px`
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const pixelW = Math.max(1, Math.round(width * dpr))
    const pixelH = Math.max(1, Math.round(height * dpr))
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    const doc = documentRef.current
    const alpha = opacityRef.current
    const project = projectRef.current
    if (!doc || !project || alpha <= 0) {
      markersRef.current = []
      namesRef.current = []
      clearHover()
      return
    }
    const effectiveDistance = distanceRef.current <= 1.0 ? 2.8 : distanceRef.current
    const projected = projectGlobeSettlementMarkers(
      doc,
      effectiveDistance,
      project,
      width,
      height,
      selectedIdRef.current,
      minTierRankRef.current,
      functionsRef.current,
    )
    const candidates = labelsRef.current ? settlementLabelMarkers(
      projected, settlementLabelRankForGlobeDistance(effectiveDistance), selectedIdRef.current,
      settlementLabelLimitForGlobeDistance(effectiveDistance),
    ) : []
    const { names, markers } = placeSettlementLabels(candidates, width, height, selectedIdRef.current,
      row => settlementDisplayName(row, tier => t(`settlement.tierLabel.${tier}`)), measureName, projected)
    namesRef.current = names
    markersRef.current = markers
    if (hoverIdRef.current && !markers.some((marker) => marker.record.id === hoverIdRef.current)) {
      clearHover()
    }
    const tracePolygon = (tier: ProjectedSettlementMarker['record']['tier'], x: number, y: number, radius: number) => {
      const points = settlementMarkerPolygon(tier, x, y, radius)
      ctx.beginPath()
      ctx.moveTo(points[0][0], points[0][1])
      for (let i = 1; i < points.length; i++) ctx.lineTo(points[i][0], points[i][1])
      ctx.closePath()
    }
    ctx.globalAlpha = Math.min(1, alpha)
    ctx.lineJoin = 'round'
    for (const marker of markers) {
      const selected = marker.record.id === selectedIdRef.current
      const hovered = marker.record.id === hoverIdRef.current
      if (selected || hovered) {
        tracePolygon(marker.record.tier, marker.x, marker.y, marker.radius + 4)
        ctx.strokeStyle = '#ffffff'
        ctx.lineWidth = 1.6
        ctx.stroke()
      }
      tracePolygon(marker.record.tier, marker.x, marker.y, marker.radius + 1.4)
      ctx.fillStyle = 'rgba(7,11,18,0.85)'
      ctx.fill()
      tracePolygon(marker.record.tier, marker.x, marker.y, marker.radius)
      ctx.fillStyle = marker.color
      ctx.fill()
      ctx.strokeStyle = selected ? '#ffffff' : 'rgba(7,11,18,0.9)'
      ctx.lineWidth = selected ? 1.2 : 0.7
      ctx.stroke()
    }
    if (names.length) {
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'left'
      for (const { marker, text, left: x, y, style } of names) {
        ctx.font = style.font
        const selected = marker.record.id === selectedIdRef.current
        ctx.strokeStyle = 'rgba(7,11,18,0.85)'
        ctx.lineWidth = 3
        ctx.strokeText(text, x, y)
        ctx.fillStyle = selected ? '#ffffff' : style.color
        ctx.fillText(text, x, y)
      }
    }
    ctx.globalAlpha = 1
  }, [bindSource, clearHover, measureName, projectRef, t])

  useEffect(() => {
    let raf = 0
    const loop = () => {
      draw()
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => {
      cancelAnimationFrame(raf)
      unbind()
    }
  }, [draw, unbind])

  useEffect(() => {
    if (!interactive) {
      unbind()
      if (sourceRef.current) sourceRef.current.style.cursor = ''
    }
  }, [interactive, unbind])

  if (!settlementDocument) return null
  const tooltipX = hover ? Math.min(hover.clientX + 12, Math.max(8, window.innerWidth - 244)) : 0
  const tooltipY = hover ? Math.min(hover.clientY + 12, Math.max(8, window.innerHeight - 64)) : 0
  return (
    <>
      <canvas
        ref={canvasRef}
        className="pointer-events-none"
        style={{ position: 'fixed', zIndex: 12, left: 0, top: 0 }}
      />
      {interactive && hover && (
        <div
          className="pointer-events-none max-w-[240px] rounded border border-space-border bg-space-panel/95 px-2 py-1 text-[11px] text-gray-200 shadow-lg"
          style={{ position: 'fixed', zIndex: 40, left: tooltipX, top: tooltipY }}
        >
          <div className="truncate font-medium text-gray-100">
            {settlementDisplayName(hover.record, tier => t(`settlement.tierLabel.${tier}`))}
          </div>
          <div className="truncate text-gray-400">
            {t(`settlement.tierLabel.${settlementDisplayTier(hover.record.tier)}`)}
            {' · '}
            {hover.record.population.toLocaleString()}
            {' · '}
            {t(`settlement.functionLabel.${hover.record.primary_function}`)}
          </div>
        </div>
      )}
    </>
  )
}
