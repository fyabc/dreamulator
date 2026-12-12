import { useEffect, useRef, useState } from 'react'
import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { GalaxyNeighborhood } from '../api/client'

export type CosmicScale = 'galaxy' | 'neighborhood'

interface Props {
  data: GalaxyNeighborhood
  scale: CosmicScale
  onScaleChange: (next: CosmicScale) => void
  onEnterSystem: () => void
}

function seededRand(seed: number) {
  let s = (seed >>> 0) || 1
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

export default function GalaxyViewer({ data, scale, onScaleChange, onEnterSystem }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [labels, setLabels] = useState<Array<{ id: string; text: string; x: number; y: number; color: string }>>([])
  const scaleRef = useRef(scale)
  scaleRef.current = scale
  const onScaleChangeRef = useRef(onScaleChange)
  onScaleChangeRef.current = onScaleChange
  const onEnterSystemRef = useRef(onEnterSystem)
  onEnterSystemRef.current = onEnterSystem

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const width = Math.max(1, el.clientWidth)
    const height = Math.max(1, el.clientHeight)

    const scene = new THREE.Scene()
    scene.background = new THREE.Color('#03040a')

    const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 500)
    const renderer = new THREE.WebGLRenderer({ antialias: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
    renderer.setSize(width, height)
    el.innerHTML = ''
    el.appendChild(renderer.domElement)

    const controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.dampingFactor = 0.08
    controls.enablePan = false

    // --- Galaxy group (units = kpc) ---
    const galaxyGroup = new THREE.Group()
    const { galaxy } = data
    const rand = seededRand(data.seed + 101)
    const count = 12000
    const positions = new Float32Array(count * 3)
    const colors = new Float32Array(count * 3)
    const coreColor = new THREE.Color('#ffdfa0')
    const armColor = new THREE.Color('#7cc4ff')
    const outerColor = new THREE.Color('#b8d4ff')
    const pitch = Math.tan((galaxy.arm_pitch_deg * Math.PI) / 180)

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
      positions[i * 3] = Math.cos(angle) * r
      positions[i * 3 + 1] = y
      positions[i * 3 + 2] = Math.sin(angle) * r

      const t = Math.min(1, r / galaxy.disk_radius_kpc)
      const c = isBulge ? coreColor.clone() : armColor.clone().lerp(outerColor, t)
      const bright = 0.55 + 0.45 * rand()
      colors[i * 3] = c.r * bright
      colors[i * 3 + 1] = c.g * bright
      colors[i * 3 + 2] = c.b * bright
    }
    const galGeo = new THREE.BufferGeometry()
    galGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    galGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
    const galMat = new THREE.PointsMaterial({
      size: 0.22,
      vertexColors: true,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
    galaxyGroup.add(new THREE.Points(galGeo, galMat))

    // Host system marker in galaxy
    const azRad = (galaxy.host_azimuth_deg * Math.PI) / 180
    const hostGalPos = new THREE.Vector3(
      Math.cos(azRad) * galaxy.host_galactocentric_kpc,
      galaxy.host_z_kpc,
      Math.sin(azRad) * galaxy.host_galactocentric_kpc,
    )
    const beaconGeo = new THREE.SphereGeometry(0.28, 16, 16)
    const beaconMat = new THREE.MeshBasicMaterial({ color: '#22d3ee' })
    const beacon = new THREE.Mesh(beaconGeo, beaconMat)
    beacon.position.copy(hostGalPos)
    galaxyGroup.add(beacon)

    const ringGeo = new THREE.RingGeometry(0.45, 0.58, 32)
    ringGeo.rotateX(-Math.PI / 2)
    const ringMat = new THREE.MeshBasicMaterial({ color: '#22d3ee', side: THREE.DoubleSide, transparent: true, opacity: 0.75 })
    const ring = new THREE.Mesh(ringGeo, ringMat)
    ring.position.copy(hostGalPos)
    galaxyGroup.add(ring)
    scene.add(galaxyGroup)

    // --- Neighborhood group (units = light-years) ---
    const nbGroup = new THREE.Group()
    // Central host star
    const hostMesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.55, 20, 20),
      new THREE.MeshBasicMaterial({ color: '#22d3ee' }),
    )
    nbGroup.add(hostMesh)

    // Reference distance rings (10, 20, 30 ly)
    for (const r of [10, 20, 30]) {
      const rGeo = new THREE.RingGeometry(r - 0.06, r + 0.06, 72)
      rGeo.rotateX(-Math.PI / 2)
      nbGroup.add(new THREE.Mesh(rGeo, new THREE.MeshBasicMaterial({
        color: '#334155', side: THREE.DoubleSide, transparent: true, opacity: 0.5,
      })))
    }

    // Neighbor stars
    const nbPos = new Float32Array(data.neighbors.length * 3)
    const nbCol = new Float32Array(data.neighbors.length * 3)
    const labelTargets: Array<{ id: string; text: string; pos: THREE.Vector3; color: string }> = [
      { id: 'host', text: `${data.host_star_name} (${data.host_spectral_class})`, pos: new THREE.Vector3(0, 0.8, 0), color: '#22d3ee' },
    ]
    data.neighbors.forEach((star, idx) => {
      nbPos[idx * 3] = star.x_ly
      nbPos[idx * 3 + 1] = star.z_ly
      nbPos[idx * 3 + 2] = star.y_ly
      const col = new THREE.Color(star.color_hex)
      nbCol[idx * 3] = col.r
      nbCol[idx * 3 + 1] = col.g
      nbCol[idx * 3 + 2] = col.b
      if (idx < 10 || star.apparent_magnitude < 2.5) {
        labelTargets.push({
          id: star.id,
          text: `${star.name} · ${star.distance_ly} ly`,
          pos: new THREE.Vector3(star.x_ly, star.z_ly + 0.5, star.y_ly),
          color: star.color_hex,
        })
      }
    })
    const nbGeo = new THREE.BufferGeometry()
    nbGeo.setAttribute('position', new THREE.BufferAttribute(nbPos, 3))
    nbGeo.setAttribute('color', new THREE.BufferAttribute(nbCol, 3))
    nbGroup.add(new THREE.Points(nbGeo, new THREE.PointsMaterial({
      size: 0.9,
      vertexColors: true,
      transparent: true,
      opacity: 0.95,
    })))
    scene.add(nbGroup)

    // Sync initial camera for active scale
    const applyScale = (mode: CosmicScale) => {
      galaxyGroup.visible = mode === 'galaxy'
      nbGroup.visible = mode === 'neighborhood'
      if (mode === 'galaxy') {
        controls.target.copy(hostGalPos)
        camera.position.set(hostGalPos.x + 12, 16, hostGalPos.z + 18)
        controls.minDistance = 2.5
        controls.maxDistance = 50
      } else {
        controls.target.set(0, 0, 0)
        camera.position.set(18, 16, 26)
        controls.minDistance = 2.0
        controls.maxDistance = 68
      }
      controls.update()
    }
    applyScale(scaleRef.current)

    // Wheel overshoot transitions: Galaxy <-> Neighborhood <-> Solar System
    let transitionLock = false
    const onWheel = (ev: WheelEvent) => {
      if (transitionLock) return
      const dist = camera.position.distanceTo(controls.target)
      if (scaleRef.current === 'galaxy' && ev.deltaY < 0 && dist <= 3.2) {
        transitionLock = true
        onScaleChangeRef.current('neighborhood')
        globalThis.setTimeout(() => { transitionLock = false }, 500)
      } else if (scaleRef.current === 'neighborhood' && ev.deltaY > 0 && dist >= 64) {
        transitionLock = true
        onScaleChangeRef.current('galaxy')
        globalThis.setTimeout(() => { transitionLock = false }, 500)
      } else if (scaleRef.current === 'neighborhood' && ev.deltaY < 0 && dist <= 2.4) {
        transitionLock = true
        onEnterSystemRef.current()
      }
    }
    renderer.domElement.addEventListener('wheel', onWheel, { passive: true })

    const onResize = () => {
      const w = Math.max(1, el.clientWidth)
      const h = Math.max(1, el.clientHeight)
      camera.aspect = w / h
      camera.updateProjectionMatrix()
      renderer.setSize(w, h)
    }
    window.addEventListener('resize', onResize)

    let raf = 0
    let frame = 0
    const proj = new THREE.Vector3()
    const animate = () => {
      raf = requestAnimationFrame(animate)
      if (scaleRef.current === 'galaxy') {
        galaxyGroup.rotation.y += 0.0005
      }
      controls.update()
      renderer.render(scene, camera)
      frame++
      if (frame % 6 === 0) {
        const w = el.clientWidth
        const h = el.clientHeight
        const items = scaleRef.current === 'neighborhood'
          ? labelTargets.slice(0, 14)
          : [{ id: 'host-gal', text: `${data.host_star_name} (${galaxy.host_galactocentric_kpc} kpc)`, pos: hostGalPos.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), galaxyGroup.rotation.y), color: '#22d3ee' }]
        const next: Array<{ id: string; text: string; x: number; y: number; color: string }> = []
        for (const item of items) {
          proj.copy(item.pos).project(camera)
          if (proj.z < 1 && proj.x >= -0.95 && proj.x <= 0.95 && proj.y >= -0.95 && proj.y <= 0.95) {
            next.push({
              id: item.id,
              text: item.text,
              x: (proj.x * 0.5 + 0.5) * w,
              y: (-proj.y * 0.5 + 0.5) * h,
              color: item.color,
            })
          }
        }
        setLabels(next)
      }
    }
    animate()

    return () => {
      cancelAnimationFrame(raf)
      renderer.domElement.removeEventListener('wheel', onWheel)
      window.removeEventListener('resize', onResize)
      controls.dispose()
      renderer.dispose()
    }
  }, [data, scale])

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#03040a]">
      <div ref={containerRef} className="h-full w-full" />
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {labels.map((lb) => (
          <div
            key={lb.id}
            style={{ left: lb.x, top: lb.y, color: lb.color }}
            className="absolute -translate-x-1/2 -translate-y-full whitespace-nowrap rounded bg-black/55 px-1.5 py-0.5 font-mono text-[10px]"
          >
            {lb.text}
          </div>
        ))}
      </div>
    </div>
  )
}
