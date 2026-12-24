import { describe, expect, it } from 'vitest'
import { KDTree3D } from '../../components/map/utils/kdtree'
import { fillCellIdMap } from './cellIdRaster'

type Point = [number, number, number, number]

function compare(points: Point[], width: number, height: number) {
  const tree = new KDTree3D(points, true)
  const ids = Uint32Array.from(points, p => p[3])
  const [x, y, z] = [0, 1, 2].map(axis => Float64Array.from(points, p => p[axis]))
  const actual = fillCellIdMap({ ids, x, y, z }, width, height)
  const rad = Math.PI / 180
  const expected = Uint32Array.from(actual, (_, i) => {
    const lon = ((i % width) / (width - 1) * 360 - 180) * rad
    const lat = (90 - Math.floor(i / width) / (height - 1) * 180) * rad
    return tree.nearest(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon))
  })
  expect(actual).toEqual(expected)
}

describe('nearest cell raster', () => {
  it('matches double precision at the poles, the date line and between unevenly spaced sites', () => {
    const points = Array.from({ length: 1000 }, (_, i): Point => {
      const y = (i + 0.5) / 500 - 1
      const r = Math.sqrt(1 - y * y)
      return [r * Math.cos(i * 2.4), y, r * Math.sin(i * 2.4), i * 7]
    })
    points.push([-1, 0, 1e-9, 19], [-1, 0, -1e-9, 41], [0, 1.00001, 0, 31])
    compare(points, 193, 97)
    compare(points, 128, 64)
  })

  it('preserves tree tie breaking, uncovered regions and empty inputs', () => {
    compare([[1, 0, 0, 92], [1, 0, 0, 27], [0, 1, 0, 56]], 33, 17)
    compare([], 4, 3)
  })
})
