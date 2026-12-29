import { epsSpecs, inParameterRange } from '../api/parameterRegistry'

export type SurfaceKey = 'mixed_layer_depth_m'
  | 'soil_water_capacity_mm'
  | 'bare_land_albedo'
  | 'open_water_albedo'
  | 'cold_snow_albedo'
  | 'melting_snow_albedo'
  | 'maximum_ice_albedo'
  | 'melting_ice_albedo'
  | 'land_roughness_m'
export type SurfaceSettings = Record<SurfaceKey, number>
export const epsPath = epsSpecs[0].storage.file
export const surfaceKeys = epsSpecs.map(spec => spec.id.slice(4) as SurfaceKey)
export const surfaceDefaults = Object.fromEntries(epsSpecs.map(spec =>
  [spec.id.slice(4), spec.default])) as SurfaceSettings

export function surfaceFromParameters(fields: readonly { id: string; value: number | null }[], draft: Record<string, number | null> = {}) {
  const settings = { ...surfaceDefaults }
  for (const key of surfaceKeys) {
    const id = 'eps.' + key
    const value = draft[id] !== undefined ? draft[id] : fields.find(item => item.id === id)?.value
    if (value !== undefined) settings[key] = value ?? NaN
  }
  return settings
}

export function orderedAlbedos(s: SurfaceSettings) {
  return s.cold_snow_albedo >= s.melting_snow_albedo && s.maximum_ice_albedo >= s.melting_ice_albedo
}

export function validSurface(s: SurfaceSettings) {
  return orderedAlbedos(s) && epsSpecs.every((spec, i) => inParameterRange(s[surfaceKeys[i]], spec.range))
}

/** A millimetre of liquid water contributes one kilogram per square metre. */
export function surfaceBoundary(mask: ArrayLike<number>, settings: SurfaceSettings = surfaceDefaults) {
  if (!validSurface(settings)) throw new RangeError('Invalid EPS surface settings')
  const bands = (value: number) => [value, value]
  return {
    soilWaterCapacityKgPerM2: Array.from(mask, land => land * settings.soil_water_capacity_mm),
    mixedLayerDepthM: Array.from(mask, () => settings.mixed_layer_depth_m),
    landRoughnessM: Array.from(mask, land => land ? settings.land_roughness_m : 0.01),
    landOptics: { bare: bands(settings.bare_land_albedo), coldSnow: bands(settings.cold_snow_albedo),
      meltingSnow: bands(settings.melting_snow_albedo) },
    oceanOptics: { openWater: bands(settings.open_water_albedo), iceAt273K: bands(settings.melting_ice_albedo),
      maximumIce: bands(settings.maximum_ice_albedo) },
  }
}
