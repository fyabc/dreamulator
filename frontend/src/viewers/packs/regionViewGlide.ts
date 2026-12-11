/**
 * Gliding the region map from where it stood into the frame of a changed
 * selection. A view is a centre in map kilometres (east, north) and a zoom.
 */

import { kmToLonLat, lonLatToKm, type PackWindow } from './packCoords'

export interface RegionView {
  x: number
  y: number
  zoom: number
}

/** Duration of the glide; the map then rests exactly on the new frame. */
export const GLIDE_MS = 280

/** Ease-out cubic: the view leaves at the speed of the gesture and settles. */
export function glideEase(t: number) {
  return 1 - (1 - t) ** 3
}

/** The view `t` of the way through the glide from `from` to `to`, `t` in [0, 1]. */
export function glidedView(from: RegionView, to: RegionView, t: number): RegionView {
  const eased = glideEase(Math.max(0, Math.min(1, t)))
  return {
    x: from.x + (to.x - from.x) * eased,
    y: from.y + (to.y - from.y) * eased,
    zoom: from.zoom + (to.zoom - from.zoom) * eased,
  }
}

/** A view recorded in the frame of an earlier selection, expressed in the frame of the current one. */
export function viewInFrame(view: RegionView & { window: PackWindow }, frame: PackWindow): RegionView {
  const { x, y } = lonLatToKm(kmToLonLat(view.x, view.y, view.window), frame)
  return { x, y, zoom: view.zoom }
}
