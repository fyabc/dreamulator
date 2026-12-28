import RBush from 'rbush'
import type { LonLat } from '../map/utils/mapCoords'
import { PRECIP_SCALE, PRECIP_TOTAL_LIMIT_MM, TEMPERATURE_LIMIT_C, TEMPERATURE_SCALE, TERRAIN_SCALE } from '../map/utils/colorScales'
import type { ElevationRaster } from './elevationRaster'
import { lonLatToKm, type PackWindow } from './packCoords'
import type { PackMeta, RiverData } from './types'

const hex = (color: readonly [number, number, number]) =>
  `#${color.map(channel => channel.toString(16).padStart(2, '0')).join('')}`

/** Condition layers reuse the global map's colour scales so both read alike. */
export const regionFields = {
  terrain: { field: 'elevation_m', unit: 'm', range: [-8000, 5000], colors: TERRAIN_SCALE.map(stop => hex(stop.color)), adaptive: true },
  temperature: { field: 'temperature_mean_c', unit: '°C', range: [-TEMPERATURE_LIMIT_C, TEMPERATURE_LIMIT_C], colors: TEMPERATURE_SCALE.map(stop => hex(stop.color)) },
  temperatureStd: { field: 'temperature_std_c', unit: '°C', range: [0, 30], colors: ['#eff7e2', '#7bc9b0', '#3b8fa2', '#354687', '#35154d'] },
  precipitation: { field: 'precipitation_total_mm', unit: 'mm/yr', range: [0, PRECIP_TOTAL_LIMIT_MM], colors: PRECIP_SCALE.map(stop => hex(stop.color)), log: true },
  precipitationCv: { field: 'precipitation_cv_pct', unit: '%', range: [0, 250], colors: ['#eff7e2', '#7bc9b0', '#3b8fa2', '#354687', '#35154d'] },
  runoff: { field: 'runoff', unit: 'mm/yr', range: [0, 2000], colors: ['#faf2db', '#addbb3', '#63b7ac', '#317d9d', '#214370'] },
} as const

export const regionConditionLayers = ['terrain', 'temperature', 'temperatureStd', 'precipitation', 'precipitationCv'] as const
export const regionFieldLayers = [...regionConditionLayers, 'runoff'] as const
export const regionPackBaseLayers = ['mapElevation', ...regionFieldLayers] as const
export type RegionFieldLayer = typeof regionFieldLayers[number]
export type RegionPackBaseLayer = typeof regionPackBaseLayers[number]
export type RegionRasterSource = 'source' | 'grid'

/** Where a refinement input comes from and what the viewer can say about it. */
export type RegionFieldRole = 'condition' | 'hydrology'
export type RegionFieldOrigin = 'elevation' | 'climate' | 'derived'

/**
 * The refinement input list, in pipeline order.  Terrain Diffusion reads the
 * five `condition` fields; the `hydrology` fields only feed the river and lake
 * extraction that follows it.  `origin` is what the row's source label says:
 * elevation (truth / mesh / import), climate (model grid) or derived (computed
 * from other fields rather than being a primary input).
 */
export const regionInputRoles: Record<RegionFieldLayer, { role: RegionFieldRole; origin: RegionFieldOrigin }> = {
  terrain: { role: 'condition', origin: 'elevation' },
  temperature: { role: 'condition', origin: 'climate' },
  temperatureStd: { role: 'condition', origin: 'climate' },
  precipitation: { role: 'condition', origin: 'climate' },
  precipitationCv: { role: 'condition', origin: 'climate' },
  runoff: { role: 'hydrology', origin: 'derived' },
}

export const regionConditionInputLayers = regionConditionLayers
export const regionHydrologyInputLayers = ['runoff'] as const satisfies readonly RegionFieldLayer[]

export function regionConditionSources(meta: PackMeta | null) {
  return (['source', 'grid'] as const).filter(source =>
    regionConditionLayers.some(layer => meta?.condition_layers?.[source].includes(regionFields[layer].field)))
}

export function regionFieldSource(meta: PackMeta | null, layer: RegionFieldLayer, selected: RegionRasterSource) {
  const source = layer === 'runoff' ? 'source' : selected
  return meta?.condition_layers?.[source].includes(regionFields[layer].field) ? source : undefined
}

export function regionFieldLabel(layer: RegionPackBaseLayer, source?: RegionRasterSource) {
  if (layer === 'mapElevation') return 'packs.conditions.map'
  return `packs.conditions.${layer === 'temperature' && source === 'source' ? 'surfaceTemperature' : layer}`
}

export function regionFieldAt(point: LonLat, window: PackWindow, raster: ElevationRaster) {
  const { x, y } = lonLatToKm(point, window)
  if (Math.abs(x) > window.extentKmX / 2 + 1e-8 || Math.abs(y) > window.extentKmY / 2 + 1e-8) return undefined
  const col = Math.min(raster.width - 1, Math.max(0, Math.floor((0.5 + x / window.extentKmX) * raster.width)))
  const row = Math.min(raster.height - 1, Math.max(0, Math.floor((0.5 - y / window.extentKmY) * raster.height)))
  const value = raster.values[row * raster.width + col]
  return Number.isFinite(value) ? { row, col, value } : undefined
}

// Extend the hover stroke for readability, stopping at forks. Probe values still come from the hit segment.
export function riverHighlight(rivers: RiverData) {
  const nodes = new Map<string, number[]>()
  const key = ([y, x]: number[]) => y.toFixed(6) + ',' + x.toFixed(6)
  rivers.segs.forEach((line, i) => {
    for (const point of line) {
      const k = key(point)
      const indices = nodes.get(k)
      if (indices) indices.push(i)
      else nodes.set(k, [i])
    }
  })
  return (index: number) => {
    const seen = new Set([index])
    for (const start of rivers.segs[index]) {
      let at = key(start)
      for (let i = 0; i < 5; i++) {
        const links = nodes.get(at)
        if (links?.length !== 2) break
        const next = links.find(id => !seen.has(id))
        if (next === undefined) break
        seen.add(next)
        const [a, b] = rivers.segs[next]
        at = key(a) === at ? key(b) : key(a)
      }
    }
    return Array.from(seen, id => rivers.segs[id])
  }
}

// Keep hit testing independent of the source grid and of display zoom.
export function riverSegments(rivers: RiverData) {
  const tree = new RBush<{ minX: number; minY: number; maxX: number; maxY: number; index: number }>()
  tree.load(rivers.segs.flatMap(([[a,b],[c,d]], index) => Number.isFinite(rivers.flows[index])
    ? [{ minX: Math.min(b,d), maxX: Math.max(b,d), minY: Math.min(a,c), maxY: Math.max(a,c), index }] : []))
  return ({ x, y }: { x: number; y: number }, radius: number) => {
    let best = radius ** 2
    let hit: { x: number; y: number; index: number; flow: number; regime: number } | undefined
    for (const { index } of tree.search({ minX:x-radius, minY:y-radius, maxX:x+radius, maxY:y+radius })) {
      const [[a,b],[c,d]] = rivers.segs[index]
      const dx = d-b, dy = c-a
      const t = Math.min(1, Math.max(0, ((x-b)*dx + (y-a)*dy) / (dx*dx + dy*dy || 1)))
      const px = b+t*dx, py = a+t*dy
      const distance = (x-px)**2 + (y-py)**2
      if (distance > best || (distance === best && hit && index >= hit.index)) continue
      best = distance
      hit = { x:px, y:py, index, flow:rivers.flows[index], regime:rivers.regimes[index] }
    }
    return hit
  }
}

export function indexRegionRivers(rivers: RiverData) {
  const nearest = riverSegments(rivers)
  return (point: { x: number; y: number }) => {
    const hit = nearest(point, 2)
    return hit && { flow: hit.flow, regime: hit.regime }
  }
}
