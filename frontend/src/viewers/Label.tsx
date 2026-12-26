/**
 * Label — screen-space annotation with leader line for celestial bodies.
 *
 * Inspired by Space Engine / Celestia / Universe Sandbox:
 * - A white crosshair marks the body's projected screen position.
 * - A thin leader line extends upward to a text label.
 * - The label stays visible even when the body is sub-pixel at system scale.
 * - When zoomed in close enough that the body geometry is visible, the
 *   label and its leader move above the limb and the crosshair disappears.
 *
 * Rendered via @react-three/drei <Html> which projects a 3D world-space
 * anchor to a screen-space HTML element.
 */

import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { Vector3, type Group } from 'three'
import { Html } from '@react-three/drei'

interface LabelProps {
  radiusAU: number
  /** Display name */
  name: string
  /** Dot/line color (CSS) */
  color: string
  /** Glow shadow color for the dot (CSS, defaults to color) */
  glowColor?: string
  /** Additional info line shown below the name (e.g. "G2V · 5772 K") */
  subtitle?: string
  /** Whether this body is currently selected */
  selected?: boolean
  /** Whether the label should be visible (false = hidden for decluttering) */
  visible?: boolean
  /** Click handler */
  onClick?: () => void
  /** Double-click handler — triggers camera focus */
  onDoubleClick?: () => void
  /** Pointer hover handler */
  onHover?: (hovering: boolean) => void
}

export default function Label({
  radiusAU,
  name,
  color,
  glowColor,
  subtitle,
  selected,
  visible = true,
  onClick,
  onDoubleClick,
  onHover,
}: LabelProps) {
  const glow = glowColor ?? color
  const anchor = useRef<Group>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const eye = useMemo(() => new Vector3(), [])
  useFrame(({ camera, size }) => {
    const node = overlay.current
    if (!node || !anchor.current) return
    anchor.current.getWorldPosition(eye).applyMatrix4(camera.matrixWorldInverse)
    const depth = -eye.z
    if (depth <= radiusAU) {
      node.hidden = true
      return
    }
    // Project the upper tangent of the sphere, not a fixed offset from its centre.
    const focal = size.height * camera.projectionMatrix.elements[5] / 2
    const tangent = Math.sqrt(depth * depth + eye.y * eye.y - radiusAU * radiusAU)
    const upper = (eye.y * depth + radiusAU * tangent) / (depth * depth - radiusAU * radiusAU)
    const radius = Math.ceil(focal * (upper - eye.y / depth))
    const gap = Math.max(0, radius - 4)
    node.hidden = size.height / 2 - focal * upper < 85 && radius > 18
    const offset = gap + 'px'
    if (node.style.bottom !== offset) node.style.bottom = offset
    const cross = radius > 7 ? 'none' : 'block'
    if (node.style.getPropertyValue('--cross') !== cross) node.style.setProperty('--cross', cross)
  })

  if (!visible && !selected) return null

  const crossSize = selected ? 14 : 10
  const crossColor = selected ? '#9fe5d7' : 'rgba(255,255,255,0.5)'

  const label = (
    <Html
      zIndexRange={selected ? [101, 101] : [100, 0]}
      style={{ pointerEvents: 'none', overflow: 'visible' }}
    >
      {/*
       * Layout: crosshair center = body position (anchor point).
       * Text + leader line are absolutely positioned above the crosshair.
       */}
      <div ref={overlay} style={{ position: 'relative', userSelect: 'none' }}>
        {/* Text + leader line — anchored to crosshair center, grows upward */}
        <div
          style={{
            position: 'absolute',
            bottom: 0,
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
          }}
        >
          {/* Text label */}
          <div
            onClick={(e) => {
              e.stopPropagation()
              onClick?.()
            }}
            onDoubleClick={(e) => {
              e.stopPropagation()
              onDoubleClick?.()
            }}
            onPointerEnter={() => onHover?.(true)}
            onPointerLeave={() => onHover?.(false)}
            style={{
              pointerEvents: 'auto',
              cursor: onClick ? 'pointer' : 'default',
              textAlign: 'center',
              marginBottom: 2,
            }}
          >
            <div
              style={{
                color: '#fff',
                fontSize: 13,
                fontWeight: 600,
                fontFamily: 'Inter, system-ui, sans-serif',
                textShadow: `0 0 4px ${glow}, 0 0 8px rgba(0,0,0,0.9)`,
                whiteSpace: 'nowrap',
                letterSpacing: '0.03em',
              }}
            >
              {name}
            </div>
            {subtitle && (
              <div
                style={{
                  color: 'rgba(255,255,255,0.78)',
                  fontSize: 11,
                  fontFamily: 'Inter, system-ui, sans-serif',
                  textShadow: '0 0 4px rgba(0,0,0,0.9)',
                  whiteSpace: 'nowrap',
                  marginTop: 1,
                }}
              >
                {subtitle}
              </div>
            )}
          </div>

          {/* Leader line — bottom edge meets crosshair center */}
          <div
            style={{
              width: 1,
              height: 42,
              background: `linear-gradient(to bottom, ${color}a0, ${color}44)`,
            }}
          />
        </div>

        {/* Crosshair — centered at body position (Space Engine style) */}
        <div
          onClick={(e) => {
            e.stopPropagation()
            onClick?.()
          }}
          onDoubleClick={(e) => {
            e.stopPropagation()
            onDoubleClick?.()
          }}
          onPointerEnter={(e) => {
            e.stopPropagation()
            onHover?.(true)
          }}
          onPointerLeave={() => onHover?.(false)}
          style={{
            pointerEvents: 'auto',
            cursor: onClick ? 'pointer' : 'default',
            position: 'relative',
            display: 'var(--cross, block)',
            width: crossSize,
            height: crossSize,
            transform: 'translate(-50%, -50%)',
          }}
        >
          {/* Horizontal line */}
          <div
            style={{
              position: 'absolute',
              top: '50%',
              left: 0,
              right: 0,
              height: 1,
              marginTop: -0.5,
              background: crossColor,
            }}
          />
          {/* Vertical line */}
          <div
            style={{
              position: 'absolute',
              left: '50%',
              top: 0,
              bottom: 0,
              width: 1,
              marginLeft: -0.5,
              background: crossColor,
            }}
          />
        </div>
      </div>
    </Html>
  )
  return <group ref={anchor}>{label}</group>
}
