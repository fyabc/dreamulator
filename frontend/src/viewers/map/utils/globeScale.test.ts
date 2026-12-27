import { Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import {
  globeCameraPath, globeNearPlane, GLOBE_OVERVIEW_DISTANCE, GLOBE_PREVIEW_MIN_DISTANCE,
  GLOBE_REGION_ENTRY_DISTANCE, POLE_LABEL_HEIGHT, POLE_LABEL_SIZE,
  overviewCameraDistance, overviewProjectionZoom, regionCameraDistance,
} from './globeScale'

describe('globe region scale preview', () => {
  it('uses the shorter viewport dimension to fit the selection corners', () => {
    const spanKm = 150
    const radiusKm = 6371
    const aspect = 0.65
    const wide = regionCameraDistance(spanKm, radiusKm, 40, 1.5)
    const tall = regionCameraDistance(spanKm, radiusKm, 40, aspect)
    const corner = spanKm / (Math.SQRT2 * radiusKm)

    expect(tall).toBeGreaterThan(wide)
    expect(Math.sin(corner) / (tall - Math.cos(corner))).toBeCloseTo(Math.tan(Math.PI / 9) * aspect * 0.82)
  })

  it('stays above the preview floor and uses the overview for planet-scale windows', () => {
    expect(regionCameraDistance(1, 6371, 40, 1)).toBe(GLOBE_PREVIEW_MIN_DISTANCE)
    expect(regionCameraDistance(19000, 6371, 40, 1)).toBe(overviewCameraDistance(40, 1))
  })

  it('fits the globe silhouette in a portrait viewport without changing direction', () => {
    const distance = overviewCameraDistance(40, 0.6)
    expect(Math.asin(1 / distance)).toBeLessThan(Math.atan(Math.tan(Math.PI / 9) * 0.6))
  })

  it.each([16 / 9, 844 / 761, 1, 390 / 595, 336 / 600])(
    'keeps the overview and both polar labels in frame at aspect %f',
    (aspect) => {
      const zoom = overviewProjectionZoom(40, aspect)
      const vertical = Math.tan(Math.PI / 9) / zoom
      const silhouette = Math.tan(Math.asin(1 / GLOBE_OVERVIEW_DISTANCE))
      const label = (POLE_LABEL_HEIGHT + POLE_LABEL_SIZE / 2) / GLOBE_OVERVIEW_DISTANCE
      expect(silhouette).toBeLessThan(vertical * Math.min(1, aspect))
      expect(label / vertical).toBeLessThanOrEqual(0.961)
      expect(silhouette / (vertical * Math.min(1, aspect))).toBeGreaterThan(0.8)
    },
  )

  it('preserves recording and width-limited portrait framing', () => {
    expect(overviewProjectionZoom(40, 1.5, false)).toBe(1)
    expect(overviewProjectionZoom(40, 0.6)).toBe(overviewProjectionZoom(40, 0.6, false))
  })

  it('approaches the other side of the globe without crossing the surface', () => {
    const start = new Vector3(0, 0, GLOBE_OVERVIEW_DISTANCE)
    const end = new Vector3(0, 0, -GLOBE_PREVIEW_MIN_DISTANCE)
    const path = globeCameraPath(start, end)
    const position = new Vector3()

    path(position, 0)
    expect(position.distanceTo(start)).toBeCloseTo(0)
    let previousDistance = position.length()
    for (let frame = 1; frame <= 20; frame++) {
      path(position, frame / 20)
      const distance = position.length()
      expect(distance).toBeGreaterThan(1)
      expect(distance).toBeLessThan(previousDistance)
      previousDistance = distance
    }
    expect(position.distanceTo(end)).toBeCloseTo(0)
  })

  it('keeps the near plane ahead of the globe surface at the closest allowed distance', () => {
    expect(GLOBE_REGION_ENTRY_DISTANCE).toBeLessThan(1.2)
    expect(GLOBE_REGION_ENTRY_DISTANCE).toBeGreaterThan(GLOBE_PREVIEW_MIN_DISTANCE)
    expect(globeNearPlane(GLOBE_REGION_ENTRY_DISTANCE)).toBeLessThan((GLOBE_REGION_ENTRY_DISTANCE - 1) * 0.3)
    expect(globeNearPlane(GLOBE_OVERVIEW_DISTANCE)).toBe(0.1)
  })

  it('keeps the viewing direction fixed when zooming on the same location', () => {
    const direction = new Vector3(1, 2, -3).normalize()
    const path = globeCameraPath(direction.clone().multiplyScalar(1.05), direction.clone().multiplyScalar(2.8))
    const position = new Vector3()
    path(position, 0.5)
    expect(position.length()).toBeCloseTo(1.3)
    expect(position.normalize().distanceTo(direction)).toBeCloseTo(0)
  })
})
