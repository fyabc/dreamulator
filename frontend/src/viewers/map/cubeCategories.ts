import { useEffect, useMemo } from 'react'
import * as THREE from 'three'
import type { NamingRegion } from '../../api/settlements'
import type { YearlyClimateData } from '../../api/yearlyClimate'
import { useMapDisplaySettings, type NamingView } from '../../stores/mapDisplaySettings'
import { cubeBytes } from './cubeTextures'
import { oceanCell, paintOverlay, paintUcc } from './layerBakes'
import { namingColors } from './namingRegions'
import type { ColorMode, CVTMesh } from './types'

const thematic = ['biomes', 'soil', 'provinces', 'domesticable', 'koppen', 'ucc', 'namingRegions'] as const
type Theme = typeof thematic[number]
type Field = Theme | 'plates' | 'boundaries'

export function cubeTheme(layers: Record<ColorMode, number>) {
  return thematic.find(key => layers[key] > 0)
}

export function categoryTexture(mesh: CVTMesh, fields: Field[], seaLevel: number,
  yearly?: YearlyClimateData | null, regions?: NamingRegion[], view?: NamingView) {
  const grid = mesh.grid
  if (!grid || mesh.cells.length !== 6 * grid.face_size ** 2) throw new Error('Invalid cube field dimensions')
  const count = mesh.cells.length
  const pixels = new Uint8Array(count * fields.length * 4)
  // Alpha carries two flags. The coastline follows the land mask even where a
  // category is absent (for example soil on exposed oceanic crust).
  for (const cell of mesh.cells) {
    if (!oceanCell(cell, seaLevel)) pixels[4 * cell.id + 3] = 170
  }
  fields.forEach((field, slice) => {
    const write = (id: number, rgb: [number, number, number]) => {
      if (id < 0 || id >= count) return
      const i = (slice * count + id) * 4
      pixels[i] = rgb[0]
      pixels[i + 1] = rgb[1]
      pixels[i + 2] = rgb[2]
      pixels[i + 3] += 85
    }
    if (field === 'ucc') {
      if (yearly) paintUcc(yearly, mesh, write)
    } else if (field === 'namingRegions') {
      if (regions) namingColors(regions, view).forEach((rgb, id) => write(id, rgb))
    } else paintOverlay(field, mesh, seaLevel, write)
  })
  const tex = cubeBytes(pixels, grid.face_size, THREE.RGBAFormat, fields.length)
  tex.colorSpace = THREE.SRGBColorSpace
  return { tex, axes: new Float32Array(grid.frames.flat(2)), size: grid.face_size, fields }
}

export function useCubeCategories(mesh: CVTMesh | null | undefined, layers: Record<ColorMode, number>,
  seaLevel: number, rasterOverride: boolean, yearly?: YearlyClimateData | null, regions?: NamingRegion[]) {
  const theme = rasterOverride ? undefined : cubeTheme(layers)
  const plates = layers.plates > 0, boundaries = layers.boundaries > 0
  const view = useMapDisplaySettings(s => theme === 'namingRegions' ? s.namingView : undefined)
  const climate = theme === 'ucc' ? yearly : null
  const names = theme === 'namingRegions' ? regions : undefined
  const data = useMemo(() => {
    if (!mesh?.grid) return null
    const fields: Field[] = theme ? [theme] : []
    if (plates) fields.push('plates')
    if (boundaries) fields.push('boundaries')
    return fields.length ? categoryTexture(mesh, fields, seaLevel, climate, names, view) : null
  }, [mesh, theme, plates, boundaries, seaLevel, climate, names, view])
  useEffect(() => () => data?.tex.dispose(), [data])
  return useMemo(() => {
    if (!data) return null
    const opacity = new THREE.Vector3()
    data.fields.forEach((key, index) => opacity.setComponent(index, layers[key]))
    return { ...data, opacity, standalone: !!theme }
  }, [data, layers, theme])
}

export type CubeCategories = NonNullable<ReturnType<typeof useCubeCategories>>
