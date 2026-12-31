import { geoEqualEarth, geoEquirectangular, geoGraticule, geoMercator, geoOrthographic, geoPath } from 'd3-geo'

import type { View } from './types'

const constructors = { equalEarth: geoEqualEarth, plateCarree: geoEquirectangular,
  mercator: geoMercator, orthographic: geoOrthographic }
const sphere = { type: 'Sphere' as const }

export function createProjection(view: View, width: number) {
  const globe = view.kind === 'orthographic'
  const projection = constructors[view.kind]().scale(1).translate([0, 0])
  const [[left, top], [right, bottom]] = geoPath(projection).bounds(sphere)
  const scale = width / (right - left)
  const height = Math.round((bottom - top) * scale)
  projection.scale(scale).translate([width / 2, height / 2])
    .rotate([-view.lon, globe ? -view.lat : 0, 0]).precision(.15)
  const inverse = projection.invert!
  // Parallels in all three global views are straight, with constant
  // longitude spacing. Two inverse evaluations suffice for an entire row.
  const row = (y: number) => {
    const [, lat] = inverse([width / 2, y])!
    const delta = (inverse([width / 2 + 1, y])![0] - view.lon + 540) % 360 - 180
    return { lat, delta }
  }
  // Orthographic screen coordinates are the east and north components
  // of a unit vector. Recover its near-side depth, then undo the tilt.
  // Avoid allocating D3's intermediate arrays for each pixel of the disc.
  const rad = Math.PI / 180
  const cos = Math.cos(view.lat * rad), sin = Math.sin(view.lat * rad)
  const hemisphere = (x: number, y: number) => {
    const east = (x - width / 2) / scale
    const north = (height / 2 - y) / scale
    const depth = Math.sqrt(Math.max(0, 1 - east * east - north * north))
    const lon = view.lon + Math.atan2(east, depth * cos - north * sin) / rad
    const lat = Math.asin(Math.max(-1, Math.min(1, depth * sin + north * cos))) / rad
    return { lon, lat }
  }
  return { projection, hemisphere, row, width, height, view }
}

type Frame = ReturnType<typeof createProjection>
export type Raster = Pick<ImageData, 'width' | 'height' | 'data'>

function interpolate(source: Raster, lon: number, lat: number, dest: Uint8ClampedArray, offset: number) {
  const { width, height, data } = source
  const x = (lon / 360 + .5) * width - .5
  const y = Math.max(0, Math.min(height - 1, (.5 - lat / 180) * height - .5))
  const col = Math.floor(x), row = Math.floor(y)
  const first = (col % width + width) % width
  const i = (row * width + first) * 4, j = (row * width + (first + 1) % width) * 4
  const step = row < height - 1 ? width * 4 : 0
  const u = x - col, v = y - row
  // Interpolate premultiplied colour to avoid halos around transparent coastlines.
  const a = (1-u)*(1-v)*data[i+3], b = u*(1-v)*data[j+3]
  const c = (1-u)*v*data[i+step+3], d = u*v*data[j+step+3]
  const alpha = a + b + c + d
  if (alpha <= 0) return
  for (let k = 0; k < 3; k++) {
    dest[offset+k] = (a*data[i+k] + b*data[j+k] + c*data[i+step+k] + d*data[j+step+k]) / alpha
  }
  dest[offset+3] = alpha
}

export function paintRows(frame: Frame, source: Raster, start: number, target: Raster) {
  const { width, height, row, view, hemisphere } = frame
  for (let dy = 0; dy < target.height; dy++) {
    const y = start + dy + .5
    const dest = target.data
    if (view.kind === 'orthographic') {
      const radius = width / 2
      const half = Math.sqrt(Math.max(0, radius ** 2 - (y - height / 2) ** 2))
      for (let x = Math.floor(radius - half); x < radius + half; x++) {
        const { lon, lat } = hemisphere(x + .5, y)
        interpolate(source, lon, lat, dest, (dy * width + x) * 4)
      }
    } else {
      const { lat, delta } = row(y)
      const half = Math.min(width / 2, 180 / delta)
      for (let x = Math.floor(width / 2 - half); x < width / 2 + half; x++) {
        interpolate(source, view.lon + (x + .5 - width / 2) * delta, lat, dest, (dy * width + x) * 4)
      }
    }
  }
}

export function finishMap(ctx: OffscreenCanvasRenderingContext2D, frame: Frame, gridOnly: boolean) {
  const { projection, width, view } = frame
  const path = geoPath(projection, ctx)
  ctx.save()
  ctx.beginPath()
  path(sphere)
  if (!gridOnly && (view.kind === 'orthographic' || view.kind === 'equalEarth')) {
    ctx.globalCompositeOperation = 'destination-in'
    ctx.fill()
    ctx.globalCompositeOperation = 'source-over'
  }
  if (view.grid || gridOnly) {
    ctx.clip()
    ctx.beginPath()
    path(geoGraticule().step([15, 15]).precision(1)())
    ctx.strokeStyle = 'rgba(0, 16, 26, .38)'
    ctx.lineWidth = width / 770
    ctx.stroke()
    ctx.strokeStyle = 'rgba(255, 255, 255, .72)'
    ctx.lineWidth = width / 1550
    ctx.stroke()
  }
  ctx.restore()
}
