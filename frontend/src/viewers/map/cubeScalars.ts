import * as THREE from 'three'
import type { MonthlyClimateData } from '../../api/monthlyClimate'
import type { CVTMesh } from './types'
import { extendFaces } from './cubeTextures'
import { cellTemperatureLapse } from './climateDownscale'
import { inlandLake } from './rasterDomain'
import { isLandOnlyScalar, isOceanCell, scalarMonthValues, scalarScale, scalarValue, type ScalarLayer } from './scalarLayers'
import { makeScalarPalette } from './scalarPalette'

/** Only the selected period is uploaded. RGB stores physical value, model
 * height and lapse rate. Alpha stores validity + 2 * surface class. */
export function scalarFaces(mesh: CVTMesh, field: ScalarLayer, sea: number,
  climate: MonthlyClimateData | null, month: number | null, seasonal: Float32Array | null) {
  const { grid, cells } = mesh
  if (!grid || cells.length !== 6 * grid.face_size ** 2) throw new Error('Invalid cube field dimensions')
  const n = grid.face_size, side = n + 2
  const monthly = month === null ? undefined : scalarMonthValues(field, climate)
  const pixels = new Float32Array(6 * side * side * 4)
  const landOnly = isLandOnlyScalar(field)
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    const j = 4 * ((Math.floor(i / (n*n)) * side + Math.floor(i/n) % n + 1) * side + i % n + 1)
    const ocean = isOceanCell(cell, sea)
    const domain = ocean ? 0 : inlandLake(cell) ? 2 : 1
    pixels[j+3] = 2 * domain
    if (landOnly && domain !== 1) continue
    const value = seasonal ? seasonal[i] : scalarValue(field, cell, sea, monthly,
      i * (climate?.months ?? 0) + (month ?? 0), month ?? 0)
    if (!Number.isFinite(value)) continue
    pixels[j] = value
    pixels[j+3]++
    if (field === 'temperature') {
      const lapse = cellTemperatureLapse(cell, climate, i, cells.length)
      pixels[j+1] = ocean ? 0 : Math.max(0, cell.elevation - sea)
      pixels[j+2] = Number.isFinite(lapse) ? lapse : 0
    }
  }
  extendFaces(pixels, grid, true)
  const tex = new THREE.DataArrayTexture(pixels, side, side, 6)
  tex.type = THREE.FloatType
  tex.minFilter = tex.magFilter = THREE.NearestFilter
  tex.generateMipmaps = false
  tex.needsUpdate = true
  const scale = scalarScale(field, !!monthly, cells, sea)
  return { tex, palette: makeScalarPalette(scale), axes: new Float32Array(grid.frames.flat(2)),
    range: new THREE.Vector3(scale.min, scale.max, scale.log ? Math.log1p(scale.max) : 0), landOnly }
}

export type CubeScalar = ReturnType<typeof scalarFaces> & { smooth: boolean }
