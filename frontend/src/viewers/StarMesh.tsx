/**
 * StarMesh — renders a star at real astronomical proportions.
 *
 * The sphere geometry uses the actual stellar radius converted to AU
 * (e.g. Sol ≈ 0.00465 AU). At system-view distances this is sub-pixel,
 * which is physically correct — Space Engine behaves the same way.
 *
 * Visibility is handled by:
 * 1. A shared glow sprite behind the photosphere.
 * 2. A PointLight that illuminates nearby planets at any zoom.
 * 3. The Label component (dot + leader line + name) via <Html>.
 */

import { useRef, useMemo, useEffect } from 'react'
import { useFrame } from '@react-three/fiber'
import * as THREE from 'three'
import { CursorStack } from './utils/cursorStack'
import { temperatureToColor, luminosityToGlowIntensity } from './utils/starColor'
import { solarRadiiToAU } from './utils/scale'
import { skyGlow, stellarGlowSize } from './celestial/glow'
import Label from './Label'
import BodyMaterial from './celestial/BodyMaterial'
import { Surface } from './celestial/surface'

interface StarData {
  id: string
  name: string
  temperature?: number | null
  radius?: number | null
  luminosity?: number | null
  spectral_class?: string
  luminosity_class?: string
  mass?: number | null
  position?: { x: number; y: number; z: number }
  derived?: {
    computed_temperature?: number
    computed_radius?: number
    computed_luminosity?: number
  }
}

interface StarMeshProps {
  star: StarData
  onSelect?: (star: StarData) => void
  /** Double-click: fly camera to this body (radius in AU for zoom-limit) */
  onFocus?: (position: [number, number, number], radiusAU: number) => void
  isSelected?: boolean
  labelVisible?: boolean
}

export default function StarMesh({ star, onSelect, onFocus, isSelected, labelVisible = true }: StarMeshProps) {
  const glowRef = useRef<THREE.Sprite>(null)
  const glow = useMemo(() => new THREE.CanvasTexture(skyGlow(true)), [])
  useEffect(() => () => glow.dispose(), [glow])

  // Resolve from input or derived
  const temperature = star.derived?.computed_temperature ?? star.temperature ?? 5772
  const radiusSun = star.derived?.computed_radius ?? star.radius ?? 1.0
  const luminosity = star.derived?.computed_luminosity ?? star.luminosity ?? 1.0

  const color = temperatureToColor(temperature)
  const realRadiusAU = solarRadiiToAU(radiusSun)
  const glowIntensity = luminosityToGlowIntensity(luminosity)

  // Position in AU
  const pos: [number, number, number] = star.position
    ? [star.position.x, star.position.y, star.position.z]
    : [0, 0, 0]

  // A flat halo at the centre depth leaves the opaque photosphere intact.
  const world = useMemo(() => new THREE.Vector3(), [])
  useFrame(({ camera, size }) => {
    const sprite = glowRef.current
    if (!sprite) return
    sprite.getWorldPosition(world).applyMatrix4(camera.matrixWorldInverse)
    const pixelAU = -2 * world.z / (size.height * camera.projectionMatrix.elements[5])
    if (pixelAU > 0) sprite.scale.setScalar(pixelAU * stellarGlowSize(2 * realRadiusAU / pixelAU))
  })

  const typeLabel = `${star.spectral_class ?? ''}${star.luminosity_class ?? ''} · ${Math.round(temperature)} K`

  return (
    <group position={pos}>
      {/* Point light — illuminates planets regardless of zoom */}
      <pointLight
        color={color}
        intensity={Math.min(8, glowIntensity * 3)}
        distance={100}
        decay={1.5}
      />

      {/* Real-scale star sphere */}
      <mesh
        onClick={(e) => {
          e.stopPropagation()
          onSelect?.(star)
        }}
        onDoubleClick={(e) => {
          e.stopPropagation()
          onFocus?.(pos, realRadiusAU)
        }}
        onPointerOver={(e) => {
          e.stopPropagation()
          CursorStack.enter('pointer')
        }}
        onPointerOut={() => {
          CursorStack.leave()
        }}
      >
        <sphereGeometry args={[realRadiusAU, 96, 64]} />
        <BodyMaterial kind={Surface.star} tint={color} />
      </mesh>

      <sprite ref={glowRef}>
        <spriteMaterial
          map={glow}
          color={color}
          transparent
          blending={THREE.AdditiveBlending}
          depthWrite={false}
        />
      </sprite>

      {/* Label with leader line */}
      {labelVisible && <Label
        radiusAU={realRadiusAU}
        star
        name={star.name}
        color={`#${color.getHexString()}`}
        glowColor={`#${color.getHexString()}`}
        subtitle={typeLabel}
        selected={isSelected}
        onClick={() => onSelect?.(star)}
        onDoubleClick={() => onFocus?.(pos, realRadiusAU)}
      />}
    </group>
  )
}

export type { StarData }
