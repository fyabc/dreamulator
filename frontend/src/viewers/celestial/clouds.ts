import type { Texture } from 'three'
import type { MapMetadata } from '../map/types'

export type CloudAtlas = NonNullable<MapMetadata['cloud_atlas']>
export interface CloudTexture { texture: Texture; heights: CloudAtlas }
export interface PlanetMaps { terrain: Texture; clouds?: CloudTexture }

/** Use the video generator's two altitudes, scaled into body radii. */
export function shellHeights(atlas: CloudAtlas, radiusKm: number) {
  return { x: atlas.low_km / radiusKm, y: atlas.cirrus_km / radiusKm }
}
