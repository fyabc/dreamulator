import * as THREE from 'three'
import type { GalaxyNeighborhood } from '../api/client'

export const LY_TO_UNITS = 25
export const KPC_TO_UNITS = 140

// The overview fits each disk into the same orbit-controls range. Keep the
// HUD conversion in step with the transform applied about the host origin.
export function overviewUnitsPerKpc(data: GalaxyNeighborhood) {
  return 920 / data.galaxy.disk_radius_kpc
}

export function seededRand(seed: number) {
  let s = (seed >>> 0) || 1
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

// The host star is the origin at both scales. The distance units differ.
export function buildNeighborhood(data: GalaxyNeighborhood) {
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
}

export function buildGalaxy(data: GalaxyNeighborhood, count = 12000) {
  const { galaxy } = data
  const rand = seededRand(data.seed + 101)
  const pos = new Float32Array(count * 3)
  const pitch = Math.tan((galaxy.arm_pitch_deg * Math.PI) / 180)
  const elliptical = galaxy.morphology === 'elliptical'
  const azRad = (galaxy.host_azimuth_deg * Math.PI) / 180
  const hx = Math.cos(azRad) * galaxy.host_galactocentric_kpc * KPC_TO_UNITS
  const hy = galaxy.host_z_kpc * KPC_TO_UNITS
  const hz = Math.sin(azRad) * galaxy.host_galactocentric_kpc * KPC_TO_UNITS

  for (let i = 0; i < count; i++) {
    const isBulge = i < count * 0.22
    let r: number
    let angle: number
    let y: number
    if (elliptical) {
      const radius = galaxy.disk_radius_kpc * rand() ** 1.6
      const latitude = 2 * rand() - 1
      angle = 2 * Math.PI * rand()
      r = radius * Math.sqrt(1 - latitude ** 2)
      y = 0.65 * radius * latitude
    } else if (isBulge) {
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

    // Reserve the fourth draw to preserve seeded positions across material changes.
    rand()
  }
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
  return { galGeo: geo, galCenterOffset: [-hx, -hy, -hz] as [number, number, number] }
}
