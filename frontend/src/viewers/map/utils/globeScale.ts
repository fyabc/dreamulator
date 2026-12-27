import { Quaternion, Vector3 } from 'three'

export const GLOBE_OVERVIEW_DISTANCE = 2.8
// Polar decorations are in planet radii, in the plane through the globe centre.
export const AXIS_RADIUS = 1.08
export const POLE_LABEL_HEIGHT = AXIS_RADIUS + 0.1
export const POLE_LABEL_SIZE = 0.16
export const GLOBE_PREVIEW_MIN_DISTANCE = 1.03
/** Camera distance (planet radii) whose surface scale matches the 2D map's 50× entry zoom. */
export const GLOBE_REGION_ENTRY_DISTANCE = 1.08
export const GLOBE_MAX_DISTANCE = 8

/** Near plane kept well in front of the closest surface at any allowed camera distance. */
export function globeNearPlane(distance: number): number {
  return Math.min(0.1, Math.max(0.01, (distance - 1) * 0.25))
}

export type GlobeScale = 'region' | 'globe'

function viewportTangent(fovDeg: number, aspect: number) {
  return Math.tan(fovDeg * Math.PI / 360) * Math.min(1, aspect)
}

export function overviewCameraDistance(fovDeg: number, aspect: number): number {
  const tangent = viewportTangent(fovDeg, aspect) * 0.9
  return Math.min(GLOBE_MAX_DISTANCE, Math.max(GLOBE_OVERVIEW_DISTANCE, Math.hypot(1, tangent) / tangent))
}

export function overviewProjectionZoom(fovDeg: number, aspect: number, showPoles = true): number {
  const halfFovTangent = Math.tan(fovDeg * Math.PI / 360)
  const globeTangent = 1 / Math.sqrt(GLOBE_OVERVIEW_DISTANCE ** 2 - 1)
  const fitWidth = halfFovTangent * aspect * 0.92 / globeTangent
  // Clean recordings keep their original horizontal framing.
  if (!showPoles) return Math.min(1, fitWidth)

  // Reserve 2% at each end of the axis, including the entire label quad.
  const poleTangent = (POLE_LABEL_HEIGHT + POLE_LABEL_SIZE / 2) / GLOBE_OVERVIEW_DISTANCE
  const fitHeight = halfFovTangent * 0.96 / Math.max(globeTangent, poleTangent)
  return Math.min(1, fitWidth, fitHeight)
}

export function regionCameraDistance(spanKm: number, radiusKm: number, fovDeg: number, aspect: number, spanKmY = spanKm): number {
  const diagonalAngle = Math.hypot(spanKm, spanKmY) / (2 * radiusKm)
  const overviewDistance = overviewCameraDistance(fovDeg, aspect)
  if (diagonalAngle >= Math.acos(1 / overviewDistance)) return overviewDistance

  const viewportTan = viewportTangent(fovDeg, aspect) * 0.82
  const fitDistance = Math.cos(diagonalAngle) + Math.sin(diagonalAngle) / viewportTan
  return Math.min(overviewDistance, Math.max(GLOBE_PREVIEW_MIN_DISTANCE, fitDistance))
}

export function globeCameraPath(start: Vector3, end: Vector3): (position: Vector3, fraction: number) => void {
  const direction = start.clone().normalize()
  const rotation = new Quaternion().setFromUnitVectors(direction, end.clone().normalize())
  const logStart = Math.log(start.length() - 1)
  const logEnd = Math.log(end.length() - 1)
  const stepRotation = new Quaternion()

  return (position, fraction) => {
    const easing = fraction * fraction * (3 - 2 * fraction)
    stepRotation.identity().slerp(rotation, easing)
    const altitude = Math.exp(logStart + (logEnd - logStart) * easing)
    position.copy(direction).applyQuaternion(stepRotation).multiplyScalar(1 + altitude)
  }
}
