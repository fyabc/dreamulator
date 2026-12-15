/**
 * A selection the user can drag on the region map. Its border moves the
 * selection and its corners change its width; the map inside stays free for
 * panning, zooming and probing. A drag is tracked in screen pixels and turned
 * into kilometres with the map's current scale.
 */

import type L from 'leaflet'
import type { RegionWindow } from '../map/regionWindow'
import { kmToLonLat, wrapLon, type PackWindow } from './packCoords'

export interface SelectionEdit {
  /** Kilometres east and north of the centre the selection had before the drag. */
  x: number
  y: number
  spanKm: number
  spanKmY: number
}

export type SelectionDrag =
  | { mode: 'move' }
  | { mode: 'resize'; corner: readonly [east: 1 | -1, north: 1 | -1] }

/**
 * The selection after a drag of `dx` × `dy` screen pixels. A border drag moves
 * the centre; a corner drag keeps the opposite corner pinned and grows each axis
 * independently towards the dragged one, so the area under the other three corners
 * stays put. `kmPerPx` is the ground scale of the map.
 */
export function draggedSelection(
  spanKm: number, spanKmY: number, drag: SelectionDrag, dx: number, dy: number, kmPerPx: number,
  limits: { min: number; max: number },
): SelectionEdit {
  if (drag.mode === 'move') return { x: dx * kmPerPx, y: -dy * kmPerPx, spanKm, spanKmY }
  const [east, north] = drag.corner
  const eastKm = dx * kmPerPx
  const northKm = -dy * kmPerPx
  const clamp = (value: number) => Math.max(limits.min, Math.min(limits.max, value))
  const sideX = clamp(spanKm + east * eastKm)
  const sideY = clamp(spanKmY + north * northKm)
  return { x: east * (sideX - spanKm) / 2, y: north * (sideY - spanKmY) / 2, spanKm: sideX, spanKmY: sideY }
}

/** The selection a finished drag stands for, as coordinates rounded for the address bar. */
export function editedWindow(edit: SelectionEdit, window: PackWindow): RegionWindow {
  const { lat, lon } = kmToLonLat(edit.x, edit.y, window)
  const spanKm = Math.round(edit.spanKm)
  const spanKmY = Math.round(edit.spanKmY)
  return { lat: Math.round(lat * 100) / 100, lon: Math.round(wrapLon(lon) * 100) / 100, spanKm,
    ...(spanKmY !== spanKm ? { spanKmY } : {}) }
}

export function describeSelection(edit: SelectionEdit, window: PackWindow): string {
  const { lat, lon } = kmToLonLat(edit.x, edit.y, window)
  return `${lat.toFixed(2)}°, ${lon.toFixed(2)}° · ${Math.round(edit.spanKm)} × ${Math.round(edit.spanKmY)} km`
}

export interface FrameMetrics {
  /** Thickness of the border's grab band. */
  edge: number
  /** Side of a corner's grab target; only its inner square is visible. */
  hit: number
  /** Side of the visible square of a corner. */
  dot: number
  /** Font size of the live label, in pixels. */
  label: number
}

/**
 * Sizes of the frame's grab targets in pixels. A touch pointer is imprecise,
 * so coarse pointers get larger ones; the extra size is invisible.
 */
export function frameMetrics(coarse: boolean): FrameMetrics {
  return coarse ? { edge: 22, hit: 36, dot: 22, label: 13 } : { edge: 12, hit: 22, dot: 14, label: 11 }
}

export interface SelectionFrameOptions {
  map: L.Map
  /** Width of the selection in kilometres; the map frame is centred on it. */
  spanKm: number
  spanKmY: number
  minSpanKm: number
  maxSpanKm: number
  /** Hover help on the border and on the corners. */
  moveTitle: string
  resizeTitle: string
  /** Text shown above the frame while it is dragged. */
  describe: (edit: SelectionEdit) => string
  onChange: (edit: SelectionEdit) => void
}

const STYLE_ID = 'region-selection-frame-style'
/** Screen pixels a pointer must move before a press counts as a drag. */
const DRAG_THRESHOLD_PX = 4

// The sizes come from the frame element's custom properties, which
// `createSelectionFrame` sets from `frameMetrics`.
const STYLE = `
.region-selection-frame { position: absolute; top: 0; left: 0; z-index: 460; pointer-events: none; }
.region-selection-frame > div { position: absolute; pointer-events: auto; touch-action: none; }
.region-selection-frame .selection-edge { background: transparent; }
.region-selection-frame .selection-edge:hover { background: rgba(125, 211, 252, 0.14); }
.region-selection-frame .selection-edge-top, .region-selection-frame .selection-edge-bottom { height: var(--frame-edge); cursor: grab; }
.region-selection-frame .selection-edge-left, .region-selection-frame .selection-edge-right { width: var(--frame-edge); cursor: grab; }
.region-selection-frame[data-dragging] .selection-edge { cursor: grabbing; background: rgba(125, 211, 252, 0.14); }
.region-selection-frame .selection-handle { width: var(--frame-hit); height: var(--frame-hit); }
.region-selection-frame .selection-handle-nw, .region-selection-frame .selection-handle-se { cursor: nwse-resize; }
.region-selection-frame .selection-handle-ne, .region-selection-frame .selection-handle-sw { cursor: nesw-resize; }
.region-selection-frame .selection-handle-dot { position: absolute; inset: calc((var(--frame-hit) - var(--frame-dot)) / 2); border-radius: 3px; background: #06121f; border: 1.5px solid #7dd3fc; box-shadow: 0 0 0 1px #071521; }
.region-selection-frame:hover .selection-handle-dot, .region-selection-frame[data-dragging] .selection-handle-dot { background: #22d3ee; border-color: #f0f9ff; }
.region-selection-frame .selection-label { pointer-events: none; transform: translate(-50%, -100%); white-space: nowrap; font: var(--frame-label)/1.3 ui-monospace, SFMono-Regular, monospace; color: #e2f2fe; background: rgba(3, 3, 8, 0.85); border: 1px solid rgba(125, 211, 252, 0.45); border-radius: 3px; padding: 2px 6px; opacity: 0; transition: opacity 0.12s; }
.region-selection-frame[data-dragging] .selection-label { opacity: 1; }
`

type Corner = 'nw' | 'ne' | 'se' | 'sw'
type Edge = 'top' | 'right' | 'bottom' | 'left'

const corners: Record<Corner, { drag: SelectionDrag; cursor: readonly [1 | -1, 1 | -1]; anchor: readonly [number, number] }> = {
  nw: { drag: { mode: 'resize', corner: [-1, 1] }, cursor: [-1, 1], anchor: [0, 0] },
  ne: { drag: { mode: 'resize', corner: [1, 1] }, cursor: [1, 1], anchor: [1, 0] },
  se: { drag: { mode: 'resize', corner: [1, -1] }, cursor: [1, -1], anchor: [1, 1] },
  sw: { drag: { mode: 'resize', corner: [-1, -1] }, cursor: [-1, -1], anchor: [0, 1] },
}

// Leaflet itself needs a window at import time, so the frame builds its own
// elements and keeps the geometry above testable without a DOM.
function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, parent: HTMLElement) {
  const node = document.createElement(tag)
  node.className = className
  parent.appendChild(node)
  return node
}

/** Places a piece of the frame: `ax` and `ay` say which of its points sits at (`x`, `y`). */
function place(element: HTMLElement, x: number, y: number, width: number, height: number, ax = 0, ay = 0) {
  element.style.left = `${x - ax * width}px`
  element.style.top = `${y - ay * height}px`
  element.style.width = `${width}px`
  element.style.height = `${height}px`
}

export function createSelectionFrame(options: SelectionFrameOptions) {
  const { map } = options
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = STYLE
    document.head.appendChild(style)
  }
  const limits = { min: options.minSpanKm, max: options.maxSpanKm }
  const size = frameMetrics(globalThis.matchMedia?.('(any-pointer: coarse)').matches ?? false)
  const { edge, hit } = size
  const root = element('div', 'region-selection-frame', map.getContainer())
  for (const [name, pixels] of Object.entries(size)) root.style.setProperty(`--frame-${name}`, `${pixels}px`)
  const edges = {} as Record<Edge, HTMLElement>
  const handles = {} as Record<Corner, HTMLElement>
  for (const edgeName of ['top', 'right', 'bottom', 'left'] as const) {
    edges[edgeName] = element('div', `selection-edge selection-edge-${edgeName}`, root)
    edges[edgeName].title = options.moveTitle
  }
  for (const corner of ['nw', 'ne', 'se', 'sw'] as const) {
    handles[corner] = element('div', `selection-handle selection-handle-${corner}`, root)
    handles[corner].title = options.resizeTitle
    // Only the inner square is drawn; the rest of the handle is grab area.
    element('span', 'selection-handle-dot', handles[corner])
  }
  const label = element('div', 'selection-label', root)

  let edit: SelectionEdit = { x: 0, y: 0, spanKm: options.spanKm, spanKmY: options.spanKmY }
  let drag: { start: SelectionDrag; x: number; y: number; spanKm: number; spanKmY: number; active: boolean } | null = null

  const update = () => {
    const scale = 2 ** map.getZoom()
    const centre = map.latLngToContainerPoint([0, 0] as L.LatLngExpression)
    const sizeX = edit.spanKm * scale
    const sizeY = edit.spanKmY * scale
    const left = centre.x + edit.x * scale - sizeX / 2
    const top = centre.y - edit.y * scale - sizeY / 2
    place(edges.top, left - edge / 2, top - edge / 2, sizeX + edge, edge)
    place(edges.bottom, left - edge / 2, top + sizeY - edge / 2, sizeX + edge, edge)
    place(edges.left, left - edge / 2, top, edge, sizeY)
    place(edges.right, left + sizeX - edge / 2, top, edge, sizeY)
    for (const corner of ['nw', 'ne', 'se', 'sw'] as const) {
      const [ax, ay] = corners[corner].anchor
      place(handles[corner], left + ax * sizeX, top + ay * sizeY, hit, hit, 0.5, 0.5)
    }
    place(label, left + sizeX / 2, top - 6, 0, 0, 0.5, 1)
  }

  const onMove = (event: PointerEvent) => {
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (!drag.active && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
    if (!drag.active) {
      drag.active = true
      root.setAttribute('data-dragging', '')
    }
    edit = draggedSelection(drag.spanKm, drag.spanKmY, drag.start, dx, dy, 2 ** -map.getZoom(), limits)
    label.textContent = options.describe(edit)
    update()
  }
  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    const finished = drag
    drag = null
    root.removeAttribute('data-dragging')
    if (!finished?.active) return
    const result = edit
    edit = { x: 0, y: 0, spanKm: options.spanKm, spanKmY: options.spanKmY }
    update()
    options.onChange(result)
  }
  const onDown = (start: SelectionDrag) => (event: PointerEvent) => {
    if (drag) return
    // The map must not take this pointer as the start of a pan.
    event.stopPropagation()
    event.preventDefault()
    try {
      (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    } catch {
      // A synthetic pointer has nothing to capture; window listeners still follow it.
    }
    drag = { start, x: event.clientX, y: event.clientY, spanKm: edit.spanKm, spanKmY: edit.spanKmY, active: false }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }
  const swallow = (event: Event) => event.stopPropagation()
  const grab = (element: HTMLElement, start: SelectionDrag) => {
    element.addEventListener('pointerdown', onDown(start))
    element.addEventListener('mousedown', swallow)
    element.addEventListener('touchstart', swallow)
  }
  for (const edge of ['top', 'right', 'bottom', 'left'] as const) grab(edges[edge], { mode: 'move' })
  for (const corner of ['nw', 'ne', 'se', 'sw'] as const) grab(handles[corner], corners[corner].drag)

  update()
  map.on('move zoom resize viewreset', update)
  return {
    update,
    remove() {
      map.off('move zoom resize viewreset', update)
      onUp()
      root.remove()
    },
  }
}
