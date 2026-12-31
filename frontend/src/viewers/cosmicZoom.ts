import { LY_TO_UNITS } from './cosmicGeometry'
import { KM_PER_AU } from './utils/scale'

export type CosmicScale = 'galaxy' | 'neighborhood' | 'system'

// OrbitControls normally applies a factor of 0.95 ** zoomSpeed per notch.
// Stretch just the two handoffs in log space, preserving the existing poses
// and speed everywhere else. The inverse also handles a step across an edge.
export const ZOOM_SPEED = 1.5
const LOG_STEP = -Math.log(0.95) * ZOOM_SPEED
const EXTRA_TRAVEL = 8 * LOG_STEP
const AU_PER_LY = 299_792.458 * 86400 * 365.25 / KM_PER_AU
const AU_PER_KPC = 1000 * 648000 / Math.PI

function band(from: number, to: number) {
  return { start: Math.log(from), width: Math.log(to / from) }
}

const local = band(110, 235)
const deep = band(800, 1650)

function fraction(x: number, { start, width }: ReturnType<typeof band>) {
  return Math.max(0, Math.min(1, (x - start) / width))
}

function travel(x: number) {
  return x + EXTRA_TRAVEL * (fraction(x, local) + fraction(x, deep))
}

function sceneLog(t: number) {
  for (const { start, width } of [local, deep]) {
    if (t <= start) break
    if (t < start + width + EXTRA_TRAVEL) return start + (t - start) * width / (width + EXTRA_TRAVEL)
    t -= EXTRA_TRAVEL
  }
  return t
}

export function wheelZoomSpeed(distance: number, deltaY: number, deltaMode: number) {
  // One notch is about 100 CSS pixels or three lines. Keep fractional
  // trackpad input and cap unusually large deltas at one notch.
  const unit = deltaMode === 0 ? 100 : deltaMode === 1 ? 3 : 1
  const steps = Math.max(-1, Math.min(1, deltaY / unit))
  const x = Math.log(distance)
  return Math.abs(sceneLog(travel(x) + steps * LOG_STEP) - x) / -Math.log(0.95)
}

function smooth(x: number) {
  return x * x * (3 - 2 * x)
}

export function cosmicView(distance: number) {
  const x = Math.log(distance)
  const near = smooth(fraction(x, local))
  const far = smooth(fraction(x, deep))
  const scale: CosmicScale = far >= 0.5 ? 'galaxy' : near >= 0.5 ? 'neighborhood' : 'system'
  return { near, far, scale, transition: (near > 0 && near < 1) || (far > 0 && far < 1) }
}

// Inside a handoff two maps of different scales coexist. The HUD gives a
// logarithmic estimate, exact again at either end of the transition.
export function cosmicDistance(distance: number, unitsPerKpc: number) {
  const { near, far } = cosmicView(distance)
  const localScale = AU_PER_LY / LY_TO_UNITS
  const au = distance * localScale ** near * (AU_PER_KPC / unitsPerKpc / localScale) ** far
  if (au >= AU_PER_KPC) return `${(au / AU_PER_KPC).toFixed(2)} kpc`
  if (au >= AU_PER_LY) return `${(au / AU_PER_LY).toFixed(2)} ly`
  return `${au.toFixed(au < 1000 ? 2 : 0)} AU`
}
