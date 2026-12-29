/**
 * PlanetMesh — renders a planet at real astronomical proportions.
 *
 * The sphere geometry uses the actual planetary radius in AU
 * (e.g. Earth ≈ 0.0000426 AU — truly tiny at system scale).
 *
 * The Label component (dot + leader line) marks the body's position
 * and keeps it findable at any zoom level.
 */

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import * as THREE from 'three'
import { EARTH_RADIUS_KM, earthRadiiToAU, formatRadius, formatMass } from './utils/scale'
import { CursorStack } from './utils/cursorStack'
import Label from './Label'
import type { CloudTexture } from './celestial/clouds'
import BodyMaterial from './celestial/BodyMaterial'
import { bodyAtmosphere, bodySpin, bodyStyleColor, surfaceKind } from './celestial/surface'

interface PlanetData {
  id: string
  name: string
  orbits: string
  body_type?: string
  planet_type?: string
  mass: number
  radius: number
  albedo?: number
  axial_tilt_deg?: number
  rotation_period_days?: number
  atmosphere?: {
    surface_pressure_atm?: number
    composition?: Record<string, number>
  } | null
  hydrosphere?: {
    water_coverage?: number
  } | null
}

interface OrbitalElementsData {
  comparison?: OrbitalElementsData
  body_id: string
  parent_id: string
  semi_major_axis_au: number
  eccentricity: number
  inclination_deg: number
  longitude_ascending_node_deg?: number
  argument_of_periapsis_deg?: number
  mean_anomaly_epoch_deg?: number
  /** Sidereal orbital period in days, from the system catalog. */
  period_days?: number
}

interface PlanetMeshProps {
  planet: PlanetData
  atDays?: number
  starPosition?: [number, number, number]
  /** Pre-computed absolute position in AU (resolved hierarchically) */
  position: [number, number, number]
  /** Optional terrain texture (equirectangular) — enables textured rendering. */
  cloudTexture?: CloudTexture
  terrainTexture?: THREE.Texture | null
  /** Whether the label should be visible (controlled by parent declutter) */
  labelVisible?: boolean
  /** Number of satellites orbiting this body (shown in subtitle) */
  satelliteCount?: number
  onSelect?: (planet: PlanetData) => void
  /** Double-click: fly camera to this body (radius in AU for zoom-limit) */
  onFocus?: (position: [number, number, number], radiusAU: number) => void
  isSelected?: boolean
}

const PLANET_TYPE_LABELS: Record<string, string> = {
  terrestrial: 'planetTypeShort.terrestrial',
  gas_giant: 'planetTypeShort.gas_giant',
  ice_giant: 'planetTypeShort.ice_giant',
  ocean_world: 'planetTypeShort.ocean_world',
  dwarf: 'planetTypeShort.dwarf',
}

export default function PlanetMesh({
  planet,
  position,
  atDays = 0,
  starPosition,
  terrainTexture, cloudTexture,
  labelVisible = true,
  satelliteCount = 0,
  onSelect,
  onFocus,
  isSelected,
}: PlanetMeshProps) {
  const { t } = useTranslation('map')

  const realRadiusAU = earthRadiiToAU(planet.radius)
  const color = useMemo(() => new THREE.Color(bodyStyleColor(planet)), [planet])
  const axialTilt = ((planet.axial_tilt_deg ?? 0) * Math.PI) / 180
  const kind = surfaceKind(planet)
  const typeKey = PLANET_TYPE_LABELS[planet.planet_type ?? '']
  const typeLabel = typeKey ? t(typeKey) : (planet.planet_type ?? '')
  const satLabel = satelliteCount > 0 ? ` · ${t('viewer.satelliteCount', { count: satelliteCount })}` : ''
  const subtitle = `${typeLabel} · ${formatRadius(planet.radius)} · ${formatMass(planet.mass)}${satLabel}`

  return (
    <group position={position}>
      {/* Real-scale planet body */}
      <mesh
        rotation={[axialTilt, bodySpin(atDays, planet.rotation_period_days), 0]}
        onClick={(e) => {
          e.stopPropagation()
          onSelect?.(planet)
        }}
        onDoubleClick={(e) => {
          e.stopPropagation()
          onFocus?.(position, realRadiusAU)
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
        <BodyMaterial key={kind}
          kind={kind} tint={color} position={position} starPosition={starPosition}
          clouds={cloudTexture} radiusKm={planet.radius * EARTH_RADIUS_KM} radiusAU={realRadiusAU}
          terrain={terrainTexture} atmosphere={bodyAtmosphere(planet)}
        />
      </mesh>

      {/* Label with leader line */}
      {labelVisible && <Label
        radiusAU={realRadiusAU}
        name={planet.name}
        color={`#${color.getHexString()}`}
        subtitle={subtitle}
        selected={isSelected}
        onClick={() => onSelect?.(planet)}
        onDoubleClick={() => onFocus?.(position, realRadiusAU)}
      />}
    </group>
  )
}

export type { PlanetData, OrbitalElementsData }
