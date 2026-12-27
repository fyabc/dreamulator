import type { PackWindow } from './packCoords'

export interface PosterView {
  turn: number
  tilt: number
  sun: number
  exaggeration: number
}

export const initialView: PosterView = { turn: 9, tilt: 29, sun: 300, exaggeration: 10 }
export const radians = (degrees: number) => degrees * Math.PI / 180

/** Orthographic axes in east, north and up. All world coordinates are kilometres. */
export function posterCamera(frame: PackWindow, view: PosterView, minM: number, maxM: number) {
  const x = frame.extentKmX, y = frame.extentKmY
  const sin = Math.sin(radians(view.turn)), cos = Math.cos(radians(view.turn))
  const rise = Math.sin(radians(view.tilt)), run = Math.cos(radians(view.tilt))
  const span = Math.max(x, y)
  const floor = Math.min(0, minM) * view.exaggeration / 1000 - span * 0.032
  const top = Math.max(0, maxM) * view.exaggeration / 1000
  const across = x * Math.abs(cos) + y * Math.abs(sin)
  const along = x * Math.abs(sin) + y * Math.abs(cos)
  const scale = Math.min(1620 / across, 837 / (along * rise + (top - floor) * run))
  const cx = 1064, cy = 555 + (top + floor) * run * scale / 2
  const right = [cos, -sin, 0], up = [sin * rise, cos * rise, run]
  const front = [-sin * run, -cos * run, rise]
  const project = (east: number, north: number, z: number) => ({
    x: cx + (east * cos - north * sin) * scale,
    y: cy - ((east * sin + north * cos) * rise + z * run) * scale,
  })
  return { right, up, front, scale, floor, cx, cy, project, range: span * 2 + top - floor }
}

export function labelVisible(x: number, y: number, z: number, frame: PackWindow,
  front: number[], vertical: number, surface: Float32Array, width: number, height: number) {
  const dx = frame.extentKmX / width, dy = frame.extentKmY / height
  for (let t = Math.min(dx, dy); ; t += Math.min(dx, dy)) {
    const i = Math.floor(x + t * front[0] / dx), j = Math.floor(y - t * front[1] / dy)
    if (i < 0 || j < 0 || i >= width || j >= height) return true
    if (surface[j * width + i] * vertical > z + t * front[2]) return false
  }
}
