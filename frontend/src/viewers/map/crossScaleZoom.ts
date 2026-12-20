import type { RegionWindow } from './regionWindow'
import type { LonLat } from './utils/mapCoords'

export interface OvershootOptions {
  /** Cumulative wheel delta magnitude needed at the boundary before triggering. */
  threshold?: number
  /** Reset accumulated overshoot if wheel events pause longer than this (ms). */
  resetMs?: number
  /** Ignore further triggers for this duration after firing (ms). */
  cooldownMs?: number
}

export interface OvershootStep {
  triggered: boolean
  /** Progress in [0, 1] toward crossing the scale boundary. */
  progress: number
}

export interface OvershootDetector {
  push: (magnitude: number, now?: number) => OvershootStep
  reset: () => void
  progress: () => number
}

/**
 * Detects deliberate continued wheel scrolling past a zoom boundary while
 * filtering single accidental ticks and preventing double-navigation.
 */
export function createOvershootDetector(options: OvershootOptions = {}): OvershootDetector {
  const threshold = options.threshold ?? 900
  const resetMs = options.resetMs ?? 900
  const cooldownMs = options.cooldownMs ?? 800
  let accumulated = 0
  let lastEventAt = -Infinity
  let lastTriggerAt = -Infinity

  return {
    push(magnitude: number, now = Date.now()): OvershootStep {
      if (!Number.isFinite(magnitude) || magnitude <= 0) {
        return { triggered: false, progress: Math.min(1, accumulated / threshold) }
      }
      if (now - lastTriggerAt < cooldownMs) {
        return { triggered: false, progress: 0 }
      }
      if (now - lastEventAt > resetMs) accumulated = 0
      lastEventAt = now
      accumulated += magnitude
      if (accumulated >= threshold) {
        accumulated = 0
        lastTriggerAt = now
        return { triggered: true, progress: 1 }
      }
      return { triggered: false, progress: Math.min(1, accumulated / threshold) }
    },
    reset() {
      accumulated = 0
    },
    progress() {
      return Math.min(1, accumulated / threshold)
    },
  }
}

/** Widest selection the local refinement accepts; the same number as the API's MAX_SPAN_KM. */
export const MAX_REGION_SPAN_KM = 550
/** Default region window span (km) when zooming in from the global map (sweet spot for local & browser TD). */
export const DEFAULT_ZOOM_IN_SPAN_KM = 120
/** Global-map 2D zoom at which continued scrolling offers the regional map. */
export const REGION_ENTRY_ZOOM = 50

/**
 * Derive a sensible regional window from the global 2D map center and zoom so
 * zooming past REGION_ENTRY_ZOOM lands on an immediately refinable local scale (~120 km).
 */
export function computeRegionWindowForZoom(
  center: LonLat,
  radiusKm: number,
  zoom: number,
): RegionWindow {
  const safeRadius = Number.isFinite(radiusKm) && radiusKm > 0 ? radiusKm : 6371
  const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : REGION_ENTRY_ZOOM
  const verticalSpanDeg = 180 / safeZoom
  const rawSpanKm = verticalSpanDeg * (Math.PI / 180) * safeRadius
  const maxAllowed = Math.max(DEFAULT_ZOOM_IN_SPAN_KM, Math.floor(Math.PI * safeRadius * 0.5))
  const clamped = Math.max(
    DEFAULT_ZOOM_IN_SPAN_KM,
    Math.min(Math.min(DEFAULT_ZOOM_IN_SPAN_KM, maxAllowed), rawSpanKm),
  )
  const spanKm = Math.round(clamped / 10) * 10
  const lat = Math.max(-85, Math.min(85, Math.round(center.lat * 100) / 100))
  const normalizedLon = ((((center.lon + 180) % 360) + 360) % 360) - 180
  const lon = Math.round(normalizedLon * 100) / 100
  return { lat, lon, spanKm }
}

/** Explore camera vertical FOV (deg); matches the explore renderer. */
export const EXPLORE_FOV_DEG = 50

/** Ground span (km) subtended by the explore camera at a given altitude (km). */
export function heightToSpanKm(heightKm: number, fovDeg: number = EXPLORE_FOV_DEG): number {
  const h = Number.isFinite(heightKm) && heightKm > 0 ? heightKm : spanToHeightKm(DEFAULT_ZOOM_IN_SPAN_KM, fovDeg)
  return 2 * h * Math.tan((fovDeg * Math.PI) / 360)
}

/** Camera altitude (km) that frames a given ground span (km) at the explore FOV. */
export function spanToHeightKm(spanKm: number, fovDeg: number = EXPLORE_FOV_DEG): number {
  const s = Number.isFinite(spanKm) && spanKm > 0 ? spanKm : DEFAULT_ZOOM_IN_SPAN_KM
  return s / (2 * Math.tan((fovDeg * Math.PI) / 360))
}
