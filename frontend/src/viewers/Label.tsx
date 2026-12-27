import { Html } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react'
import { Vector3, type Group } from 'three'
import { placeLabels, type LabelAnchor } from './stellarLabelLayout'

interface Marker extends LabelAnchor {
  anchor: Group | null
  text: HTMLDivElement | null
  radiusAU: number
  placed?: { dx: number; dy: number; radius: number }
}

const Markers = createContext<Set<Marker> | null>(null)

/** One layout pass per stellar viewport. The Html portals handle projection and picking. */
export function StellarLabels({ children }: { children: ReactNode }) {
  const markers = useMemo(() => new Set<Marker>(), [])
  const eye = useMemo(() => new Vector3(), [])
  useFrame(({ camera, size: { width, height } }) => {
    const projected: Marker[] = []
    const focal = height * camera.projectionMatrix.elements[5] / 2
    for (const marker of markers) {
      const { anchor, radiusAU: r, text } = marker
      if (!anchor || !text) continue
      anchor.getWorldPosition(eye).applyMatrix4(camera.matrixWorldInverse)
      const depth = -eye.z
      marker.x = width / 2 + focal * eye.x / depth
      marker.y = height / 2 - focal * eye.y / depth
      const visible = depth > r && marker.x >= 0 && marker.x <= width && marker.y >= 0 && marker.y <= height
      const root = text.parentElement!
      if (root.hidden !== !visible) root.hidden = !visible
      if (!visible || !marker.width) continue
      // Project the upper tangent to the sphere so the connector starts at the limb.
      const tangent = Math.sqrt(depth * depth + eye.y * eye.y - r * r)
      const upper = (eye.y * depth + r * tangent) / (depth * depth - r * r)
      marker.radius = Math.ceil(focal * (upper - eye.y / depth))
      projected.push(marker)
    }
    const layout = placeLabels(projected, width, height)
    for (const marker of projected) {
      const text = marker.text!
      const root = text.parentElement!
      const position = layout.get(marker)
      const cross = marker.radius > 7 ? 'none' : 'block'
      if (root.style.getPropertyValue('--cross') !== cross) root.style.setProperty('--cross', cross)
      const visibility = position ? 'visible' : 'hidden'
      if (text.style.visibility !== visibility) text.style.visibility = visibility
      if (!position) continue
      const { dx, dy } = position
      if (marker.placed?.dx === dx && marker.placed.dy === dy && marker.placed.radius === marker.radius) continue
      marker.placed = { dx, dy, radius: marker.radius }
      const transform = `translate(${dx}px, ${dy}px) translate(-50%, ${dy < 0 ? '-100%' : '0%'})`
      if (text.style.transform !== transform) text.style.transform = transform
      const length = Math.max(0, Math.hypot(dx, dy) - Math.max(6, marker.radius)) + 'px'
      const angle = `rotate(${Math.atan2(dx, -dy)}rad)`
      text.style.setProperty('--leader-length', length)
      text.style.setProperty('--leader-angle', angle)
      text.style.setProperty('--leader-top', dy < 0 ? '100%' : '0%')
    }
  })
  return <Markers.Provider value={markers}>{children}</Markers.Provider>
}

interface LabelProps {
  radiusAU: number
  name: string
  color: string
  glowColor?: string
  subtitle?: string
  selected?: boolean
  star?: boolean
  onClick?: () => void
  onDoubleClick?: () => void
}

export default function Label({
  radiusAU, name, color, glowColor, subtitle, selected, star, onClick, onDoubleClick,
}: LabelProps) {
  const markers = useContext(Markers)
  const compact = useThree(state => state.size.width < 560)
  const anchor = useRef<Group>(null)
  const marker = useMemo<Marker>(() => ({
    x: 0, y: 0, radius: 0, width: 0, height: 0, radiusAU,
    priority: selected ? 2 : star ? 1 : 0, anchor: null, text: null,
  }), [radiusAU, selected, star])
  useLayoutEffect(() => {
    marker.anchor = anchor.current
    markers?.add(marker)
    return () => { markers?.delete(marker) }
  }, [markers, marker])
  const observer = useRef<ResizeObserver | null>(null)
  const measure = useCallback((node: HTMLDivElement | null) => {
    observer.current?.disconnect()
    marker.placed = undefined
    marker.text = node
    if (!node) return
    observer.current = new ResizeObserver(([entry]) => {
      marker.width = Math.ceil(entry.contentRect.width)
      marker.height = Math.ceil(entry.contentRect.height)
    })
    observer.current.observe(node)
  }, [marker])

  const handlers = {
    onClick: (e: React.MouseEvent) => { e.stopPropagation(); onClick?.() },
    onDoubleClick: (e: React.MouseEvent) => { e.stopPropagation(); onDoubleClick?.() },
  }
  return (
    <group ref={anchor}>
      <Html zIndexRange={selected ? [101, 101] : [100, 0]} style={{ pointerEvents: 'none' }}>
        <div style={{ position: 'relative', userSelect: 'none' }}>
          <div ref={measure} data-stellar-label={name} {...handlers} style={{
            position: 'absolute', width: 'max-content', maxWidth: 'min(270px, 74vw)', overflowWrap: 'anywhere', visibility: 'hidden', pointerEvents: 'auto',
            cursor: 'pointer', textAlign: 'center', lineHeight: 1.4, fontFamily: 'Inter, system-ui, sans-serif',
            textShadow: '0 1px 4px #000, 0 0 8px #000',
          }}>
            <span style={{ position: 'absolute', pointerEvents: 'none', left: '50%', width: 1,
              height: 'var(--leader-length)', transform: 'var(--leader-angle)', top: 'var(--leader-top)',
              transformOrigin: 'top', background: `linear-gradient(${color}aa, ${color}55)` }} />
            <div style={{ color: selected ? '#9fe5d7' : '#fff', fontSize: 13, fontWeight: 600,
              letterSpacing: '0.03em', textShadow: `0 0 4px ${glowColor ?? color}, 0 1px 6px #000` }}>
              {name}
            </div>
            {subtitle && (!compact || selected) &&
              <div style={{ color: '#ffffffc7', fontSize: 11, marginTop: 1 }}>{subtitle}</div>}
          </div>
          <div {...handlers} style={{
            position: 'absolute', display: 'var(--cross, block)', transform: 'translate(-50%, -50%)',
            pointerEvents: 'auto', cursor: 'pointer', padding: 4,
          }}>
            <svg width={selected ? 14 : 10} height={selected ? 14 : 10} viewBox="0 0 10 10" aria-hidden="true">
              <path d="M5 0V10M0 5H10" stroke={selected ? '#9fe5d7' : '#ffffff88'} />
            </svg>
          </div>
        </div>
      </Html>
    </group>
  )
}
