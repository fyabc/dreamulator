import type { CityBuildingPose } from './cityBuildings'

// At 180 m a metre of projection is only a few pixels. Keep a guard band
// larger than the distance the camera can travel before the next query.
const range = 180
const step = 48
export const CANOPY_GLSL = `
  float canopyRetraction(vec3 anchor) {
    return smoothstep(105., ${range}.0, length(anchor));
  }
`

// Two rows (wall, lip) per layer, bottom first. Leave the back open inside
// the wall. Both renderers derive flat normals from the projected triangles.
const CANOPY_INDICES = [
  0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5,
  2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3,
]

function canopy(pose: CityBuildingPose, index: number, samples?: Float32Array) {
  const { layout, corners, height, streetClearance } = pose
  const style = layout[3] % 4, side = (layout[3] >> 2) % 4
  const bays = layout[side % 2]
  const left = side, right = (side + 1) % 4
  const a = corners[left], b = corners[right]
  const span = Math.hypot(b[0] - a[0], b[1] - a[1])
  const u = (Math.floor(bays / 2) + .5) / bays
  const half = span / bays * (style === 0 ? .39 : .47)
  const depth = Math.min(streetClearance - .1, [.95, 1.45, 1.8, 1.25][style])
  const floor = height / layout[2]
  if (depth < .45 || half < .65) return

  // Interpolate the two facade samples in exactly the same direction as
  // the entrance bay in citySurface. Omit a canopy on steep, pinched doors.
  let grade = 0
  if (samples) {
    const i = index * 5
    grade = samples[i + 1 + left] * (1 - u) + samples[i + 1 + right] * u - samples[i]
  }
  const z = floor * .9 + grade * .1
  const fall = style === 1 ? depth * .24 : depth * .08
  if (z - grade - fall - .12 < 2.05 || z >= floor) return

  const c = (b[0] - a[0]) / span, s = (b[1] - a[1]) / span
  const east = a[0] + u * (b[0] - a[0]) - pose.cx - s * .04
  const north = a[1] + u * (b[1] - a[1]) - pose.cy + c * .04
  const offsets = []
  for (const h of [-.12, .06]) {
    for (const lip of [0, 1]) {
      for (const x of [-half, half]) {
        offsets.push([c * x + s * lip * depth, s * x - c * lip * depth, h - lip * fall])
      }
    }
  }
  const color = style === 1 ? [[49, 112, 108], [164, 72, 48], [57, 79, 105]][(layout[3] >> 4) % 3]
    : style === 2 ? pose.wallColor : pose.roofColor
  return { index, east, north, z, offsets, color }
}

export type Canopy = NonNullable<ReturnType<typeof canopy>>

/** Return a replacement batch only after a move or terrain revision.
 * Plan coordinates are east, north, up in metres. */
export function nearbyCanopies(poses: CityBuildingPose[]) {
  let lastX = Infinity, lastY = Infinity, lastZ = Infinity
  let lastSamples: Float32Array | undefined
  let maxZ = -Infinity
  let outside = false
  return (x: number, y: number, z: number, samples?: Float32Array) => {
    if (samples === lastSamples && Math.hypot(x - lastX, y - lastY, z - lastZ) < step) return
    if (samples !== lastSamples || maxZ === -Infinity) {
      maxZ = -Infinity
      for (let i = 0; i < poses.length; i++) {
        maxZ = Math.max(maxZ, (samples?.[5 * i] ?? 0) + poses[i].height)
      }
    }
    // During a high speed flyover skip the neighbourhood scan entirely.
    if (outside && samples === lastSamples && z > maxZ + range + step) return
    outside = z > maxZ + range + step
    lastX = x
    lastY = y
    lastZ = z
    lastSamples = samples
    const batch: Canopy[] = []
    if (outside) return batch
    for (let i = 0; i < poses.length; i++) {
      const p = poses[i]
      const dx = p.cx - x, dy = p.cy - y
      const dz = (samples ? samples[5 * i] : 0) - z
      const reach = range + step + Math.max(p.length, p.width, p.height)
      if (dx * dx + dy * dy + dz * dz > reach * reach) continue
      const detail = canopy(p, i, samples)
      if (detail) batch.push(detail)
    }
    return batch
  }
}

export function packCanopies(batch: Canopy[], place: (item: Canopy) => (e: number, n: number, z: number) => number[]) {
  const positions = new Float64Array(batch.length * 8 * 3)
  const offsets = new Float32Array(positions.length)
  const colors = new Uint8Array(positions.length)
  const indices = new Uint32Array(batch.length * CANOPY_INDICES.length)
  let k = 0, v = 0
  for (const item of batch) {
    const point = place(item)
    const origin = point(item.east, item.north, item.z)
    for (const i of CANOPY_INDICES) indices[k++] = v + i
    for (const [e, n, z] of item.offsets) {
      const p = point(item.east + e, item.north + n, item.z + z)
      positions.set(p, 3 * v)
      colors.set(item.color, 3 * v)
      for (let i = 0; i < 3; i++) offsets[3 * v + i] = p[i] - origin[i]
      v++
    }
  }
  return { positions, offsets, colors, indices }
}
