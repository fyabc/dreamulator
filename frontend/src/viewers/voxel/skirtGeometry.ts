/**
 * Pure geometry builder for the local 3D ground skirt: a circular ring of coarse
 * terrain around the selection window so the ground runs out to a smooth horizon
 * instead of ending at a slab edge or a rectangular corner. Height is supplied by
 * a footprint-aware sampler (mip level chosen per vertex) so the noisy source
 * raster is area-averaged instead of point-sampled — point-sampling aliases into
 * radial fan streaks. A planet-curvature drop-off (relative to the ring inner
 * edge) curves the far ground below the horizon the way a real globe does. Vertex
 * colours use the same block palette and biome grass as the voxel mesher so
 * refined and unrefined ground share tone; the host scene lights it identically.
 */

import * as THREE from 'three'

export interface SkirtGeometryParams {
  lat0: number
  lon0: number
  spanKm: number
  spanKmY: number
  /** Ring width in km beyond the inner radius. */
  ringKm: number
  seaLevelM: number
  /** Metres per scene unit (preview 1000 = km units; voxel 1 = metre units). */
  unitM: number
  /** Vertical exaggeration applied to elevation above sea level. */
  exaggeration: number
  /** Planet radius in km, for the curvature drop-off. */
  radiusKm: number
  seg?: number
  radial?: number
  /** Full disc from the centre (base ground) instead of a ring around the window. */
  disc?: boolean
  /** Vertical bias in scene units (base ground sits slightly below refined). */
  yBias?: number
  /** Footprint-aware elevation sampler (metres); footprintKm is the vertex spacing. */
  heightAt: (lon: number, lat: number, footprintKm: number) => number
}

/** Build the circular ground ring with curvature and voxel-matched colours. */
export function buildSkirtGeometry(p: SkirtGeometryParams): THREE.BufferGeometry {
  const seg = p.seg ?? 128
  const radial = p.radial ?? 48
  const hx = p.spanKm / 2
  const hz = p.spanKmY / 2
  // Inner boundary is the window RECTANGLE (per-angle radius), so the ring meets
  // the window edge exactly: an inscribed circle would overlap the window
  // interior and show a circular seam; a circumscribed circle would leave gaps.
  const rIn = (theta: number): number => {
    const c = Math.abs(Math.cos(theta))
    const s = Math.abs(Math.sin(theta))
    return Math.min(c > 1e-6 ? hx / c : Infinity, s > 1e-6 ? hz / s : Infinity)
  }
  const r1 = Math.hypot(hx, hz) + p.ringKm
  const kmPerDegLon = 111.32 * Math.max(0.01, Math.cos(p.lat0 * Math.PI / 180))
  const positions: number[] = []
  const uvs: number[] = []
  const indices: number[] = []

  for (let i = 0; i <= seg; i++) {
    const theta = (i / seg) * Math.PI * 2
    const r0 = p.disc ? 0 : rIn(theta)
    for (let j = 0; j <= radial; j++) {
      const r = r0 + (r1 - r0) * j / radial
      // Curvature drop relative to the inner edge, in metres.
      const dropM = ((r * r - r0 * r0) / (2 * p.radiusKm)) * 1000
      const east = r * Math.cos(theta)
      const north = r * Math.sin(theta)
      const lon = p.lon0 + east / kmPerDegLon
      const lat = p.lat0 + north / 110.57
      const footprint = Math.max((r1 - r0) / radial, (2 * Math.PI * r) / seg)
      const elev = p.heightAt(lon, lat, footprint)
      // Water reads as a surface at sea level (like the voxel window's water),
      // not as bathymetry sunk below the fog deck; land keeps its elevation.
      const surfaceM = Math.max(elev, p.seaLevelM)
      positions.push(
        east * 1000 / p.unitM,
        (surfaceM - p.seaLevelM - dropM) * p.exaggeration / p.unitM + (p.yBias ?? 0),
        -north * 1000 / p.unitM,
      )
      uvs.push((lon + 180) / 360, (lat + 90) / 180)
    }
  }
  for (let i = 0; i < seg; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * (radial + 1) + j
      const b = a + (radial + 1)
      const c = a + 1
      const d = b + 1
      indices.push(a, c, b, b, c, d)
    }
  }

  const geometry = new THREE.BufferGeometry()
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3))
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2))
  // Flat up-normals: the ring is coarse far ground, so per-vertex curved normals
  // would fan-shade across the radial strips; uniform up-lighting reads smoother.
  const normals = new Float32Array(positions.length)
  for (let k = 1; k < normals.length; k += 3) normals[k] = 1
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  geometry.setIndex(indices)
  return geometry
}
