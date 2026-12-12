/**
 * CosmicScaleGroups — Galaxy and Local Stellar Neighborhood 3D LOD groups
 * mounted inside StellarSystemViewer's single R3F <Canvas>.
 *
 * Camera distance drives continuous cross-fade across all three scales:
 *   - System:       dist < 120 (fades out 120 -> 220)
 *   - Neighborhood: fades in 120 -> 220, full 220..950, fades out 950 -> 1400
 *   - Galaxy:       fades in 950 -> 1400, full 1400..4500
 *
 * Both Neighborhood and Galaxy are positioned so the host star sits at (0,0,0),
 * giving a seamless SpaceEngine-style continuous zoom with zero WebGL reloads.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { Html } from '@react-three/drei'
import * as THREE from 'three'
import type { GalaxyNeighborhood, NeighborStar } from '../api/client'

export type CosmicScale = 'galaxy' | 'neighborhood' | 'system'

const SCALE_DISTANCES: Record<CosmicScale, number> = {
  system: 24,
  neighborhood: 480,
  galaxy: 2600,
}

const LY_TO_UNITS = 25
const KPC_TO_UNITS = 140

function createStarGlowTexture(): THREE.CanvasTexture {
  const size = 64
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')!
  const half = size / 2
  const grad = ctx.createRadialGradient(half, half, 0, half, half, half)
  grad.addColorStop(0, 'rgba(255,255,255,1)')
  grad.addColorStop(0.25, 'rgba(255,255,255,0.85)')
  grad.addColorStop(0.55, 'rgba(255,255,255,0.25)')
  grad.addColorStop(1, 'rgba(255,255,255,0)')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, size, size)
  const tex = new THREE.CanvasTexture(canvas)
  tex.needsUpdate = true
  return tex
}

function seededRand(seed: number) {
  let s = (seed >>> 0) || 1
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

function scaleFromDistance(dist: number): CosmicScale {
  if (dist >= 1150) return 'galaxy'
  if (dist >= 170) return 'neighborhood'
  return 'system'
}

interface Props {
  data: GalaxyNeighborhood
  activeScale: CosmicScale
  scaleRequestNonce: number
  onScaleChange: (scale: CosmicScale) => void
  controlsRef: React.RefObject<{ target: THREE.Vector3; update: () => void } | null>
}

export default function CosmicScaleGroups({
  data,
  activeScale,
  scaleRequestNonce,
  onScaleChange,
  controlsRef,
}: Props) {
  const { camera } = useThree()
  const nbMatRef = useRef<THREE.PointsMaterial | null>(null)
  const nbRingMatRef = useRef<THREE.MeshBasicMaterial | null>(null)
  const galMatRef = useRef<THREE.PointsMaterial | null>(null)
  const galBeaconMatRef = useRef<THREE.MeshBasicMaterial | null>(null)
  const nbGroupRef = useRef<THREE.Group | null>(null)
  const galGroupRef = useRef<THREE.Group | null>(null)
  const [showNbLabels, setShowNbLabels] = useState(false)
  const [showGalLabel, setShowGalLabel] = useState(false)
  const [focusedStar, setFocusedStar] = useState<NeighborStar | null>(null)
  const targetFocusPosRef = useRef<THREE.Vector3 | null>(null)

  const lastReportedScale = useRef<CosmicScale>(activeScale)
  const onScaleChangeRef = useRef(onScaleChange)
  onScaleChangeRef.current = onScaleChange

  // Fly camera smoothly when user clicks a scale button or opens with ?scale=
  const targetDistRef = useRef<number | null>(null)
  useEffect(() => {
    if (scaleRequestNonce === 0 && activeScale === 'system') return
    targetDistRef.current = SCALE_DISTANCES[activeScale]
    targetFocusPosRef.current = new THREE.Vector3(0, 0, 0)
    setFocusedStar(null)
    lastReportedScale.current = activeScale
  }, [activeScale, scaleRequestNonce])

  const focusNeighbor = (star: NeighborStar) => {
    setFocusedStar(star)
    targetFocusPosRef.current = new THREE.Vector3(
      star.x_ly * LY_TO_UNITS,
      star.z_ly * LY_TO_UNITS,
      star.y_ly * LY_TO_UNITS,
    )
    targetDistRef.current = 185
  }

  const returnToHost = () => {
    setFocusedStar(null)
    targetFocusPosRef.current = new THREE.Vector3(0, 0, 0)
    targetDistRef.current = SCALE_DISTANCES.neighborhood
  }

  const starTex = useMemo(() => createStarGlowTexture(), [])
  useEffect(() => () => { starTex.dispose() }, [starTex])

  // Build Neighborhood geometry (host star at origin, 1 ly = 25 units)
  const { nbGeo, nbLabelStars } = useMemo(() => {
    const pos = new Float32Array(data.neighbors.length * 3)
    const col = new Float32Array(data.neighbors.length * 3)
    const labels: Array<{ id: string; text: string; pos: [number, number, number]; color: string }> = []
    data.neighbors.forEach((star, idx) => {
      const x = star.x_ly * LY_TO_UNITS
      const y = star.z_ly * LY_TO_UNITS
      const z = star.y_ly * LY_TO_UNITS
      pos[idx * 3] = x
      pos[idx * 3 + 1] = y
      pos[idx * 3 + 2] = z
      const c = new THREE.Color(star.color_hex)
      col[idx * 3] = c.r
      col[idx * 3 + 1] = c.g
      col[idx * 3 + 2] = c.b
      if (idx < 10 || star.apparent_magnitude < 2.5) {
        labels.push({
          id: star.id,
          text: `${star.name} · ${star.distance_ly} ly`,
          pos: [x, y + 14, z],
          color: star.color_hex,
        })
      }
    })
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3))
    return { nbGeo: geo, nbLabelStars: labels.slice(0, 12) }
  }, [data])

  // Build Galaxy geometry shifted so the host star sits at (0, 0, 0)
  const { galGeo, galCenterOffset } = useMemo(() => {
    const { galaxy } = data
    const rand = seededRand(data.seed + 101)
    const count = 12000
    const pos = new Float32Array(count * 3)
    const col = new Float32Array(count * 3)
    const coreColor = new THREE.Color('#ffdfa0')
    const armColor = new THREE.Color('#7cc4ff')
    const outerColor = new THREE.Color('#b8d4ff')
    const pitch = Math.tan((galaxy.arm_pitch_deg * Math.PI) / 180)
    const azRad = (galaxy.host_azimuth_deg * Math.PI) / 180
    const hx = Math.cos(azRad) * galaxy.host_galactocentric_kpc * KPC_TO_UNITS
    const hy = galaxy.host_z_kpc * KPC_TO_UNITS
    const hz = Math.sin(azRad) * galaxy.host_galactocentric_kpc * KPC_TO_UNITS

    for (let i = 0; i < count; i++) {
      const isBulge = i < count * 0.22
      let r: number
      let angle: number
      let y: number
      if (isBulge) {
        r = galaxy.bulge_radius_kpc * Math.pow(rand(), 1.6)
        angle = rand() * Math.PI * 2
        y = (rand() - 0.5) * galaxy.bulge_radius_kpc * 0.45 * (1 - r / (galaxy.bulge_radius_kpc + 0.1))
      } else {
        r = galaxy.bulge_radius_kpc * 0.5 + Math.pow(rand(), 0.85) * (galaxy.disk_radius_kpc - galaxy.bulge_radius_kpc * 0.5)
        const arm = i % galaxy.arm_count
        const armBase = (arm / galaxy.arm_count) * Math.PI * 2
        const spiral = Math.log(1 + r / Math.max(0.5, galaxy.bulge_radius_kpc)) / Math.max(0.1, pitch)
        const scatter = (rand() - 0.5) * (0.45 + 0.35 * (r / galaxy.disk_radius_kpc))
        angle = armBase + spiral + scatter
        y = (rand() - 0.5) * 0.45 * Math.exp(-r / (galaxy.disk_radius_kpc * 0.6))
      }
      pos[i * 3] = Math.cos(angle) * r * KPC_TO_UNITS - hx
      pos[i * 3 + 1] = y * KPC_TO_UNITS - hy
      pos[i * 3 + 2] = Math.sin(angle) * r * KPC_TO_UNITS - hz

      const t = Math.min(1, r / galaxy.disk_radius_kpc)
      const c = isBulge ? coreColor.clone() : armColor.clone().lerp(outerColor, t)
      const bright = 0.55 + 0.45 * rand()
      col[i * 3] = c.r * bright
      col[i * 3 + 1] = c.g * bright
      col[i * 3 + 2] = c.b * bright
    }
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3))
    return { galGeo: geo, galCenterOffset: [-hx, -hy, -hz] as [number, number, number] }
  }, [data])

  useFrame((_, delta) => {
    const controls = controlsRef.current
    const target = controls ? controls.target : new THREE.Vector3()
    const offset = camera.position.clone().sub(target)
    let dist = offset.length()

    // Smooth camera flight when user clicks a scale button
    if (targetDistRef.current !== null) {
      const goal = targetDistRef.current
      if (dist < 1e-3) {
        offset.set(0.6, 0.5, 0.8).normalize().multiplyScalar(goal)
        dist = goal
      } else {
        const nextDist = THREE.MathUtils.lerp(dist, goal, Math.min(1, delta * 6))
        offset.setLength(nextDist)
        dist = nextDist
      }
      // Recenter target toward focused neighbor star or origin
      if (controls && targetFocusPosRef.current) {
        controls.target.lerp(targetFocusPosRef.current, Math.min(1, delta * 6))
      } else if (goal >= 170 && controls) {
        controls.target.lerp(new THREE.Vector3(0, 0, 0), Math.min(1, delta * 6))
      }
      camera.position.copy(controls ? controls.target : target).add(offset)
      controls?.update()
      const targetClose = !targetFocusPosRef.current || !controls || controls.target.distanceTo(targetFocusPosRef.current) < 1.5
      if (Math.abs(dist - goal) / Math.max(goal, 1) < 0.02 && targetClose) {
        targetDistRef.current = null
        targetFocusPosRef.current = null
      }
    }

    // Continuous LOD cross-fade opacities + scale collapse (SpaceEngine-style)
    const nbIn = smoothstep(120, 220, dist)
    const nbCollapse = smoothstep(800, 1200, dist)
    const nbOpacity = nbIn * (1 - nbCollapse)
    const galOpacity = smoothstep(950, 1400, dist)

    if (nbGroupRef.current) {
      nbGroupRef.current.visible = nbOpacity > 0.01
      nbGroupRef.current.scale.setScalar(1 - 0.96 * nbCollapse)
    }
    if (nbMatRef.current) nbMatRef.current.opacity = 0.95 * nbOpacity
    if (nbRingMatRef.current) nbRingMatRef.current.opacity = 0.4 * nbOpacity

    if (galGroupRef.current) galGroupRef.current.visible = galOpacity > 0.01
    if (galMatRef.current) galMatRef.current.opacity = 0.88 * galOpacity
    if (galBeaconMatRef.current) galBeaconMatRef.current.opacity = 0.9 * galOpacity

    const nextNbLabel = nbOpacity > 0.4
    if (nextNbLabel !== showNbLabels) setShowNbLabels(nextNbLabel)
    const nextGalLabel = galOpacity > 0.4
    if (nextGalLabel !== showGalLabel) setShowGalLabel(nextGalLabel)

    // Sync active scale pill when user zooms freely with wheel
    if (targetDistRef.current === null) {
      const detected = scaleFromDistance(dist)
      if (detected !== lastReportedScale.current) {
        lastReportedScale.current = detected
        onScaleChangeRef.current(detected)
      }
    }
  })

  return (
    <>
      {/* Local Stellar Neighborhood LOD Group */}
      <group ref={nbGroupRef} visible={false}>
        <points
          geometry={nbGeo}
          onClick={(e) => {
            if (!showNbLabels || e.index === undefined) return
            const star = data.neighbors[e.index]
            if (star) {
              e.stopPropagation()
              focusNeighbor(star)
            }
          }}
        >
          <pointsMaterial
            ref={nbMatRef}
            map={starTex}
            size={28}
            vertexColors
            transparent
            opacity={0}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
          />
        </points>
        {[10, 20, 30].map((ly) => (
          <mesh key={ly} rotation={[-Math.PI / 2, 0, 0]}>
            <ringGeometry args={[ly * LY_TO_UNITS - 1.2, ly * LY_TO_UNITS + 1.2, 72]} />
            <meshBasicMaterial
              ref={ly === 10 ? nbRingMatRef : undefined}
              color="#334155"
              side={THREE.DoubleSide}
              transparent
              opacity={0.35}
              depthWrite={false}
            />
          </mesh>
        ))}
        {showNbLabels && nbLabelStars.map((lb) => {
          const star = data.neighbors.find((s) => s.id === lb.id)
          const isFocused = focusedStar?.id === lb.id
          return (
            <Html key={lb.id} position={lb.pos} center>
              <button
                type="button"
                onClick={() => { if (star) focusNeighbor(star) }}
                style={{ color: lb.color }}
                className={`cursor-pointer whitespace-nowrap rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ${
                  isFocused
                    ? 'border border-neon-cyan bg-black/85 ring-1 ring-neon-cyan/40'
                    : 'bg-black/60 hover:bg-black/85'
                }`}
              >
                {lb.text}
              </button>
            </Html>
          )
        })}
        {showNbLabels && focusedStar && (
          <Html
            position={[
              focusedStar.x_ly * LY_TO_UNITS,
              focusedStar.z_ly * LY_TO_UNITS - 22,
              focusedStar.y_ly * LY_TO_UNITS,
            ]}
            center
          >
            <div className="w-52 rounded border border-neon-cyan/50 bg-space-panel/95 p-2.5 text-[11px] text-gray-200 shadow-lg backdrop-blur">
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-semibold" style={{ color: focusedStar.color_hex }}>
                  {focusedStar.name}
                </span>
                <span className="rounded bg-space-surface px-1.5 py-0.5 font-mono text-[10px] text-gray-300">
                  {focusedStar.spectral_class} 型
                </span>
              </div>
              <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 font-mono text-[10px] text-gray-400">
                <span>距离</span><span className="text-right text-gray-200">{focusedStar.distance_ly} ly</span>
                <span>质量</span><span className="text-right text-gray-200">{focusedStar.mass_solar} M☉</span>
                <span>光度</span><span className="text-right text-gray-200">{focusedStar.luminosity_solar} L☉</span>
                <span>视星等</span><span className="text-right text-gray-200">{focusedStar.apparent_magnitude}</span>
              </div>
              <button
                type="button"
                onClick={returnToHost}
                className="mt-2 w-full rounded border border-space-border bg-space-surface py-1 text-[10px] text-neon-cyan hover:border-neon-cyan/60"
              >
                返回 {data.host_star_name}
              </button>
            </div>
          </Html>
        )}
      </group>

      {/* Host Galaxy LOD Group */}
      <group ref={galGroupRef} visible={false}>
        <points geometry={galGeo}>
          <pointsMaterial
            ref={galMatRef}
            map={starTex}
            size={42}
            vertexColors
            transparent
            opacity={0}
            blending={THREE.AdditiveBlending}
            depthWrite={false}
          />
        </points>
        <mesh position={[0, 0, 0]}>
          <sphereGeometry args={[32, 16, 16]} />
          <meshBasicMaterial ref={galBeaconMatRef} color="#22d3ee" transparent opacity={0} />
        </mesh>
        {showGalLabel && (
          <>
            <Html position={[0, 55, 0]} center style={{ pointerEvents: 'none' }}>
              <div className="whitespace-nowrap rounded bg-black/65 px-2 py-0.5 font-mono text-[11px] text-neon-cyan">
                {data.host_star_name} ({data.galaxy.host_galactocentric_kpc} kpc)
              </div>
            </Html>
            <Html position={galCenterOffset} center style={{ pointerEvents: 'none' }}>
              <div className="whitespace-nowrap rounded bg-black/65 px-2 py-0.5 font-mono text-[11px] text-amber-200">
                {data.galaxy.name} 银心
              </div>
            </Html>
          </>
        )}
      </group>
    </>
  )
}
