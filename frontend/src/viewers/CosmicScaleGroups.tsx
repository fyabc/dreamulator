/**
 * CosmicScaleGroups — Galaxy and Local Stellar Neighborhood 3D LOD groups
 * mounted inside StellarSystemViewer's single R3F <Canvas>.
 *
 * Both Neighborhood and Galaxy are positioned so the host star sits at (0,0,0),
 * giving a seamless SpaceEngine-style continuous zoom with zero WebGL reloads.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import { Html } from '@react-three/drei'
import * as THREE from 'three'
import { buildNeighborhood, KPC_TO_UNITS, LY_TO_UNITS, overviewUnitsPerKpc } from './cosmicGeometry'
import { createGalaxy } from './galaxy/galaxy'
import type { GalaxyNeighborhood, NeighborStar } from '../api/client'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import { overlaps } from './stellarLabelLayout'
import { cosmicView, type CosmicScale } from './cosmicZoom'
export type { CosmicScale } from './cosmicZoom'

const amber = new THREE.Color('#ffd79a')
const cyan = new THREE.Color('#22d3ee')

const SCALE_DISTANCES: Record<CosmicScale, number> = {
  system: 24,
  neighborhood: 480,
  galaxy: 2600,
}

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

interface Props {
  data: GalaxyNeighborhood
  keepSystemTarget: boolean
  activeScale: CosmicScale
  displayScale: CosmicScale
  scaleRequestNonce: number
  onScaleChange: (scale: CosmicScale) => void
  controlsRef: React.RefObject<OrbitControlsImpl | null>
}

export default function CosmicScaleGroups({
  data,
  activeScale,
  displayScale,
  keepSystemTarget,
  scaleRequestNonce,
  onScaleChange,
  controlsRef,
}: Props) {
  const { camera } = useThree()
  const nbMatRef = useRef<THREE.PointsMaterial | null>(null)
  const nbRingMatRef = useRef<(THREE.MeshBasicMaterial | null)[]>([])
  const [showGalaxy, setShowGalaxy] = useState(activeScale === 'galaxy')
  const beacon = useRef<THREE.Sprite>(null)
  const hostLabel = useRef<HTMLButtonElement>(null)
  const neighborLabels = useRef<(HTMLButtonElement | null)[]>([])
  const details = useRef<HTMLDivElement>(null)
  const nbGroupRef = useRef<THREE.Group | null>(null)
  const galGroupRef = useRef<THREE.Group | null>(null)
  const showNbLabels = displayScale === 'neighborhood'
  const showGalLabel = displayScale === 'galaxy'
  const [focusedStar, setFocusedStar] = useState<NeighborStar | null>(null)
  const targetFocusPosRef = useRef<THREE.Vector3 | null>(null)

  const lastReportedScale = useRef<CosmicScale>(activeScale)
  const lastRequest = useRef(-1)
  const onScaleChangeRef = useRef(onScaleChange)
  onScaleChangeRef.current = onScaleChange

  // Fly camera smoothly when user clicks a scale button or opens with ?scale=
  const targetDistRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    // A scale reported by the wheel must not start another automatic flight.
    if (lastRequest.current === scaleRequestNonce && lastReportedScale.current === activeScale) return
    lastRequest.current = scaleRequestNonce
    if (scaleRequestNonce === 0 && activeScale === 'system') return
    targetDistRef.current = SCALE_DISTANCES[activeScale]
    targetFocusPosRef.current = new THREE.Vector3(0, 0, 0)
    setFocusedStar(null)
    lastReportedScale.current = activeScale
  }, [activeScale, scaleRequestNonce])

  useEffect(() => {
    const controls = controlsRef.current
    if (!controls) return
    const interrupt = () => {
      targetDistRef.current = null
      targetFocusPosRef.current = null
    }
    controls.addEventListener('start', interrupt)
    return () => controls.removeEventListener('start', interrupt)
  }, [controlsRef])

  const focusNeighbor = (star: NeighborStar) => {
    setFocusedStar(star)
    targetFocusPosRef.current = new THREE.Vector3(
      star.x_ly * LY_TO_UNITS,
      star.z_ly * LY_TO_UNITS,
      star.y_ly * LY_TO_UNITS,
    )
    targetDistRef.current = 245
  }

  const returnToHost = () => {
    setFocusedStar(null)
    targetFocusPosRef.current = new THREE.Vector3(0, 0, 0)
    targetDistRef.current = SCALE_DISTANCES.neighborhood
  }

  const starTex = useMemo(() => createStarGlowTexture(), [])
  useEffect(() => () => { starTex.dispose() }, [starTex])

  const { nbGeo, nbLabelStars } = useMemo(() => buildNeighborhood(data), [data])
  // Avoid constructing density maps for users who stay at system scale.
  const galaxy = useMemo(() => showGalaxy ? createGalaxy(data, 'interactive') : null, [data, showGalaxy])
  useEffect(() => () => galaxy?.dispose(), [galaxy])

  useFrame(({ size }, delta) => {
    const controls = controlsRef.current
    const target = controls ? controls.target : new THREE.Vector3()
    const offset = camera.position.clone().sub(target)
    let dist = offset.length()

    // Smooth camera flight when user clicks a scale button
    if (targetDistRef.current !== null) {
      const goal = targetDistRef.current
      if (dist < 1e-12) {
        offset.set(0.6, 0.5, 0.8).normalize().multiplyScalar(goal)
        dist = goal
      } else {
        if (goal === SCALE_DISTANCES.galaxy) {
          // Give the overview a clear view of the disk even from the orbital plane.
          const spherical = new THREE.Spherical().setFromVector3(offset)
          spherical.phi = THREE.MathUtils.lerp(spherical.phi, .70, Math.min(1, delta * 6))
          offset.setFromSpherical(spherical)
        }
        const nextDist = Math.exp(THREE.MathUtils.lerp(Math.log(dist), Math.log(goal), 1 - Math.exp(-6 * Math.min(delta, 0.05))))
        offset.setLength(nextDist)
        dist = nextDist
      }
      // Recenter target toward focused neighbor star or origin
      const tracking = activeScale === 'system' && keepSystemTarget
      if (controls && targetFocusPosRef.current && !tracking) {
        controls.target.lerp(targetFocusPosRef.current, Math.min(1, delta * 6))
      }
      camera.position.copy(controls ? controls.target : target).add(offset)
      controls?.update()
      const targetClose = tracking || !targetFocusPosRef.current || !controls || controls.target.distanceTo(targetFocusPosRef.current) < 1.5
      if (Math.abs(dist - goal) / Math.max(goal, 1) < 0.02 && targetClose) {
        // Settle at the same distance regardless of framerate and approach direction.
        camera.position.copy(target).add(offset.setLength(goal))
        if (!tracking && controls && targetFocusPosRef.current) {
          controls.target.copy(targetFocusPosRef.current)
          camera.position.copy(controls.target).add(offset)
        }
        controls?.update()
        dist = goal
        targetDistRef.current = null
        targetFocusPosRef.current = null
      }
    }

    const { near, far, scale } = cosmicView(dist)
    const nbOpacity = near * (1 - far)
    if (nbGroupRef.current) {
      nbGroupRef.current.visible = nbOpacity > 0
      nbGroupRef.current.scale.setScalar(1 - 0.96 * far)
    }
    if (nbMatRef.current) {
      nbMatRef.current.opacity = 0.95 * nbOpacity
      nbMatRef.current.size = 28 * (1 - 0.8 * far)
    }
    for (const ring of nbRingMatRef.current) if (ring) ring.opacity = 0.4 * nbOpacity
    if (galGroupRef.current) galGroupRef.current.visible = far > 0
    if (!showGalaxy && far > 0) setShowGalaxy(true)
    galaxy?.setOpacity(far, .48 * far, 1.34 * far)

    // A single soft marker at the host origin across both overview maps.
    // Its diameter is in CSS pixels, independent of the two group transforms.
    const marker = beacon.current
    if (marker) {
      marker.visible = near > 0
      const material = marker.material
      material.opacity = near
      material.color.copy(amber).lerp(cyan, far)
      marker.scale.setScalar(2 * (6 + 11 * near + 4 * far) / (Math.max(1, size.height) * camera.projectionMatrix.elements[5]))
    }
    // Reserve the host and info card first. Read the small set of projected
    // captions together before hiding collisions, without moving any stars.
    if (showNbLabels && hostLabel.current) {
      const occupied = [hostLabel.current.getBoundingClientRect()]
      if (details.current) occupied.push(details.current.getBoundingClientRect())
      const captions = neighborLabels.current.flatMap(button =>
        button ? [{ button, rect: button.getBoundingClientRect() }] : [])
      for (const { button, rect } of captions) {
        const hidden = far > 0.2 || occupied.some(other => overlaps(rect, other))
        if (!hidden) occupied.push(rect)
        const visibility = hidden ? 'hidden' : 'visible'
        if (button.style.visibility !== visibility) button.style.visibility = visibility
      }
    }
    // Only report free zoom, never an intermediate frame of a shortcut flight.
    if (targetDistRef.current === null && scale !== lastReportedScale.current) {
      lastReportedScale.current = scale
      onScaleChangeRef.current(scale)
    }
  })

  return (
    <>
      <sprite ref={beacon} visible={false}>
        <spriteMaterial map={starTex} transparent depthWrite={false} sizeAttenuation={false} toneMapped={false} />
      </sprite>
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
        {showNbLabels && (
          <Html position={[0, 0, 0]} center>
            <button
              ref={hostLabel}
              type="button"
              onClick={returnToHost}
              className="cursor-pointer whitespace-nowrap rounded border border-amber-200/40 bg-black/80 px-2 py-0.5 font-mono text-[11px] text-amber-200"
              style={{ transform: 'translateY(-22px)' }}
            >
              {data.host_star_name}
            </button>
          </Html>
        )}
        {[10, 20, 30].map((ly, i) => (
          <mesh key={ly} rotation={[-Math.PI / 2, 0, 0]}>
            <ringGeometry args={[ly * LY_TO_UNITS - 1.2, ly * LY_TO_UNITS + 1.2, 72]} />
            <meshBasicMaterial
              ref={ring => { nbRingMatRef.current[i] = ring }}
              color="#334155"
              side={THREE.DoubleSide}
              transparent
              opacity={0.35}
              depthWrite={false}
            />
          </mesh>
        ))}
        {showNbLabels && nbLabelStars.map((lb, i) => {
          const star = data.neighbors.find((s) => s.id === lb.id)
          const isFocused = focusedStar?.id === lb.id
          return (
            <Html key={lb.id} position={lb.pos} center>
              <button
                ref={node => { neighborLabels.current[i] = node }}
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
            <div ref={details} className="w-52 rounded border border-neon-cyan/50 bg-space-panel/95 p-2.5 text-[11px] text-gray-200 shadow-lg backdrop-blur">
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
        {galaxy && (
          <group scale={overviewUnitsPerKpc(data) / KPC_TO_UNITS}>
            <primitive object={galaxy.group} />
            {showGalLabel && (
              <Html position={galaxy.center} center style={{ pointerEvents: 'none' }}>
                <div className="whitespace-nowrap rounded bg-black/65 px-2 py-0.5 font-mono text-[10px] text-amber-200">
                  {data.galaxy.name} 银心
                </div>
              </Html>
            )}
          </group>
        )}
        {showGalLabel && (
          <Html position={[0, 0, 0]} center style={{ pointerEvents: 'none' }}>
            <div className="-translate-y-[22px] whitespace-nowrap rounded bg-black/65 px-2 py-0.5 font-mono text-[11px] text-neon-cyan">
              {data.host_star_name} ({data.galaxy.host_galactocentric_kpc} kpc)
            </div>
          </Html>
        )}
      </group>
    </>
  )
}
