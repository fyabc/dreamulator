/**
 * Near-ground surface detail overlay for the explorer globe.
 *
 * Six CC0 tileable textures (ambientCG Grass001; Poly Haven grass_ground,
 * forest_ground_04, coast_sand_01, aerial_ground_rock, snow_02) are blended
 * over the terrain imagery through Cesium's `globe.material` hook. Two coarse
 * RGB masks derived from the same cell map / biome cells as the ground-cover
 * scatter select the per-biome layer weights (grass, dry grass, forest floor,
 * sand, rock, snow), excluding ocean/lakes; the fragment shader fades the
 * overlay out beyond ~140 m so it costs nothing in the distance and never
 * fights the terrain mesh (no decal quads, no z-fighting, no patch edges).
 */
import type { ExploreRectangle } from './exploreTileProtocol'
import { localLongitude } from './cityGround'
import { PLAZA_GLSL } from '../city/cityPaving'
import { Cartesian2, Cartesian3, Cartesian4, Material, type Cartographic } from 'cesium'
import detailLush from '../../assets/cover/detail_lush.webp'
import detailDry from '../../assets/cover/detail_dry.webp'
import detailForest from '../../assets/cover/detail_forest.webp'
import detailSand from '../../assets/cover/detail_sand.webp'
import detailRock from '../../assets/cover/detail_rock.webp'
import detailSnow from '../../assets/cover/detail_snow.webp'

export interface GroundDetailCell {
  id: number
  biome?: string | null
  elevation?: number | null
  water_class?: string | null
  is_lake?: boolean | null
  ice_thickness_m?: number | null
  temperature_C?: number | null
  precipitation_mm?: number | null
}

interface DetailProfile {
  lush: number
  dry: number
  forest: number
  sand: number
  rock: number
  snow: number
}

const BIOME_DETAIL: Record<string, Partial<DetailProfile>> = {
  tropical_rainforest: { lush: 0.35, forest: 0.65 },
  tropical_seasonal_forest: { lush: 0.45, dry: 0.15, forest: 0.4 },
  tropical_savanna: { lush: 0.15, dry: 0.85 },
  temperate_rainforest: { lush: 0.45, forest: 0.55 },
  temperate_forest: { lush: 0.5, dry: 0.08, forest: 0.42 },
  temperate_grassland: { lush: 0.7, dry: 0.3 },
  boreal_forest: { lush: 0.35, dry: 0.15, forest: 0.45, rock: 0.05 },
  taiga: { lush: 0.25, dry: 0.25, forest: 0.45, rock: 0.05 },
  tundra: { lush: 0.05, dry: 0.55, rock: 0.25, snow: 0.15 },
  boreal_shrubland: { lush: 0.12, dry: 0.55, forest: 0.18, rock: 0.15 },
  alpine: { lush: 0.05, dry: 0.12, rock: 0.63, snow: 0.2 },
  tropical_desert: { sand: 0.9, rock: 0.1 },
  temperate_desert: { sand: 0.85, rock: 0.15 },
  polar_ice: { snow: 1 },
  ice: { snow: 1 },
}

export interface GroundDetailMasks {
  maskA: HTMLCanvasElement
  maskB: HTMLCanvasElement
}

function makeCanvas(data: Uint8ClampedArray, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (ctx) ctx.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0)
  return canvas
}

/** Builds the two RGBA cover-mask canvases sampled by the globe detail
 *  material: maskA = [lush grass, dry grass, forest floor];
 *  maskB = [sand, rock, snow]. Weights sum to ~1 per land cell; ocean/lake
 *  cells are black. */
export function createGroundDetailMask(
  cells: ReadonlyArray<GroundDetailCell>,
  cellIdMap: Uint32Array,
  width: number,
  height: number,
  seaLevelM: number,
): GroundDetailMasks {
  const byId = new Map<number, number>()
  for (let i = 0; i < cells.length; i++) byId.set(cells[i].id, i)
  // Per-cell channels: 0 lush, 1 dry, 2 forest, 3 sand, 4 rock, 5 snow.
  const cellWeights = new Uint8Array(cells.length * 6)
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    const elev = cell.elevation ?? 0
    if (cell.water_class === 'ocean' || elev <= seaLevelM + 0.5) continue
    if (cell.is_lake) continue
    const profile = BIOME_DETAIL[cell.biome ?? ''] ?? { lush: 0.25, dry: 0.35, rock: 0.4 }
    const w = [
      profile.lush ?? 0,
      profile.dry ?? 0,
      profile.forest ?? 0,
      profile.sand ?? 0,
      profile.rock ?? 0,
      profile.snow ?? 0,
    ]
    // Climate snow overlay (coarse cell-level estimate) blends in snow detail
    // and scales the other layers down for cold, sufficiently wet cells.
    let snow = w[5]
    const temp = cell.temperature_C
    if (typeof temp === 'number' && Number.isFinite(temp)) {
      const cold = Math.max(0, Math.min(1, (2 - temp) / 4))
      const precip = cell.precipitation_mm
      const wet = typeof precip === 'number' && Number.isFinite(precip)
        ? Math.max(0, Math.min(1, (precip - 40) / 140))
        : 1
      snow = Math.max(snow, cold * wet * 0.85)
    }
    const keep = 1 - snow
    let sum = snow
    for (let k = 0; k < 5; k++) {
      w[k] *= keep
      sum += w[k]
    }
    w[5] = snow
    if (sum < 1e-4) continue
    const base = i * 6
    for (let k = 0; k < 6; k++) {
      cellWeights[base + k] = Math.min(255, Math.round(w[k] / sum * 255))
    }
  }
  const dataA = new Uint8ClampedArray(width * height * 4)
  const dataB = new Uint8ClampedArray(width * height * 4)
  for (let py = 0; py < height; py++) {
    const row = py * width
    for (let px = 0; px < width; px++) {
      const ci = byId.get(cellIdMap[row + px])
      if (ci === undefined) continue
      const base = ci * 6
      const o = (row + px) * 4
      dataA[o] = cellWeights[base]
      dataA[o + 1] = cellWeights[base + 1]
      dataA[o + 2] = cellWeights[base + 2]
      dataA[o + 3] = 255
      dataB[o] = cellWeights[base + 3]
      dataB[o + 1] = cellWeights[base + 4]
      dataB[o + 2] = cellWeights[base + 5]
      dataB[o + 3] = 255
    }
  }
  return {
    maskA: makeCanvas(dataA, width, height),
    maskB: makeCanvas(dataB, width, height),
  }
}

const GROUND_DETAIL_GLSL = `
uniform sampler2D detailLush;
uniform sampler2D detailDry;
uniform sampler2D detailForest;
uniform sampler2D detailSand;
uniform sampler2D detailRock;
uniform sampler2D detailSnow;
uniform sampler2D coverMaskA;
uniform sampler2D coverMaskB;
uniform sampler2D cityMask;
uniform vec4 cityUV;
uniform float citySpan;
uniform vec3 cityInlay;
${PLAZA_GLSL}
// Camera map position modulo DETAIL_WRAP_M (Mercator x/y, metres) and the
// camera geodetic lon/lat in radians. The detail layer adds the camera-relative
// ground offset to this world-fixed anchor so the texture stays on the terrain
// while keeping float precision at <= ~20 km instead of planetary scale.
uniform vec2 u_anchorMeters;
// xy = camera lon/lat, zw = radians per metre east/north.
uniform vec4 u_cameraGeo;

czm_material czm_getMaterial(czm_materialInput materialInput)
{
    czm_material material = czm_getDefaultMaterial(materialInput);
    material.diffuse = vec3(0.0);
    material.alpha = 0.0;

    float dist = length(materialInput.positionToEyeEC);
    if (dist > 150.0) return material;
#ifdef HAS_WATER_MASK
    // The mask encodes reflection strength. Even a low value is shallow
    // water, and dry tiles may have no mask texture at all.
    if (materialInput.waterMask > 0.0) return material;
#endif

    vec3 rel = mat3(czm_inverseView) * (-materialInput.positionToEyeEC);
    // Project short camera-relative vectors. Inverse trig on absolute
    // planet coordinates can move a fragment hundreds of metres on ANGLE.
    float camLon = u_cameraGeo.x;
    float camLat = u_cameraGeo.y;
    vec3 east = vec3(-sin(camLon), cos(camLon), 0.0);
    vec3 north = vec3(-sin(camLat) * cos(camLon), -sin(camLat) * sin(camLon), cos(camLat));
    vec2 metres = vec2(dot(rel, east), dot(rel, north));
    vec2 deltaRad = metres * u_cameraGeo.zw;
    vec2 local = u_anchorMeters + metres / max(0.1, cos(camLat));

    if (cityUV.z > 0.0) {
        // Cesium flips the canvas on upload. UV increases east and north.
        vec2 uv = cityUV.xy + deltaRad * cityUV.zw;
        if (all(greaterThanEqual(uv, vec2(0.0))) && all(lessThan(uv, vec2(1.0)))) {
            vec4 mask = texture(cityMask, uv);
            if (mask.r * mask.a >= 0.5) {
                // Field texels retain occupancy but have zero green. Rows
                // stay world anchored and fade before they alias at grazing angles.
                if (mask.g > 0.75 && mask.b < 0.5) {
                    vec3 stone = plazaStone((uv - 0.5) * citySpan, cityInlay);
                    float grain = texture(detailRock, fract(local / 3.0)).g;
                    material.diffuse = czm_gammaCorrect(stone * (0.94 + 0.14 * grain));
                    material.alpha = (1.0 - smoothstep(0.2, 0.5, mask.b))
                        * (1.0 - smoothstep(85.0, 150.0, dist));
                } else if (mask.g < 0.5) {
                    float across = mask.b > 0.5 ? local.y : local.x;
                    float row = across / 0.8;
                    float contrast = 1.0 - smoothstep(0.18, 0.48, fwidth(row));
                    vec3 leaf = texture(detailLush, fract(local / 2.4)).rgb;
                    vec3 straw = texture(detailDry, fract(local / 2.8)).rgb;
                    float grain = texture(detailDry, fract(local / 9.5)).g;
                    float edge = abs(fract(row) - 0.5) + (leaf.g - 0.5) * 0.32 + (grain - 0.5) * 0.2;
                    float furrow = smoothstep(0.21, 0.43, edge);
                    float soil = mix(0.32, furrow, contrast);
                    material.diffuse = czm_gammaCorrect(mix(leaf * vec3(1.24, 1.19, 0.88),
                        straw * vec3(0.83, 0.72, 0.56), soil));
                    material.diffuse *= 0.64 + 0.72 * grain;
                    material.alpha = 0.74 * (1.0 - smoothstep(32.0, 125.0, dist));
                }
                return material;
            }
        }
    }
    vec2 geo = u_cameraGeo.xy + deltaRad;
    vec2 maskUV = vec2(fract(geo.x / czm_twoPi + 0.5), clamp(geo.y / czm_pi + 0.5, 0.0, 1.0));

    vec3 wa = texture(coverMaskA, maskUV).rgb;
    vec3 wb = texture(coverMaskB, maskUV).rgb;
    float sum = wa.r + wa.g + wa.b + wb.r + wb.g + wb.b;
    if (sum < 0.02) {
        // Refined terrain can rise above sea level inside a coarse water cell;
        // the mesh water mask already says land, so give it a neutral dry/rock
        // ground detail instead of leaving a coarse-coloured hole.
        wa = vec3(0.22, 0.38, 0.16);
        wb = vec3(0.06, 0.18, 0.0);
        sum = 1.0;
    }

    float fade = 1.0 - smoothstep(55.0, 140.0, dist);
    float steep = 1.0 - smoothstep(1.15, 1.55, materialInput.slope);
    float alpha = fade * steep * clamp(sum, 0.0, 1.0) * 0.92;
    if (alpha < 0.01) {
        return material;
    }

    vec3 color = vec3(0.0);
    if (wa.r > 0.01) {
        color += wa.r * czm_gammaCorrect(texture(detailLush, fract(local / 2.4)).rgb);
    }
    if (wa.g > 0.01) {
        color += wa.g * czm_gammaCorrect(texture(detailDry, fract(local / 2.8 + vec2(0.23, 0.61))).rgb);
    }
    if (wa.b > 0.01) {
        color += wa.b * czm_gammaCorrect(texture(detailForest, fract(local / 3.2 + vec2(0.57, 0.19))).rgb);
    }
    if (wb.r > 0.01) {
        color += wb.r * czm_gammaCorrect(texture(detailSand, fract(local / 3.6 + vec2(0.31, 0.77))).rgb)
            * vec3(1.06, 1.0, 0.86);
    }
    if (wb.g > 0.01) {
        color += wb.g * czm_gammaCorrect(texture(detailRock, fract(local / 4.0 + vec2(0.83, 0.37))).rgb);
    }
    if (wb.b > 0.01) {
        color += wb.b * czm_gammaCorrect(texture(detailSnow, fract(local / 3.0 + vec2(0.11, 0.52))).rgb);
    }
    color /= sum;

    // Low-frequency tone modulation to break tile repetition.
    vec3 coarse = czm_gammaCorrect(texture(detailLush, fract(local / 9.5 + vec2(0.17, 0.43))).rgb);
    float coarseLum = dot(coarse, vec3(0.299, 0.587, 0.114));
    color *= 0.84 + 0.32 * clamp(coarseLum / 0.115, 0.0, 1.1);

    material.diffuse = color;
    material.alpha = alpha;
    return material;
}
`

// Least common multiple of every detail layer period (in tenths of a metre:
// 2.4, 2.8, 3.2, 3.6, 4.0, 3.0 and the 9.5 m tone layer), so shifting the
// camera anchor by this many map metres leaves every fract() phase unchanged.
const DETAIL_WRAP_M = 19152
const MAX_MERCATOR_LAT_RAD = 1.478 // ~84.7 deg; keeps the Mercator anchor finite

/** Updates the camera anchor / local basis uniforms of the detail material.
 *  Call before each frame render (camera position changes every frame while
 *  walking). Uses double precision in JS so the wrapped anchor has millimetre
 *  float32 resolution at ground level. */
export function updateGroundDetailCamera(
  material: Material,
  camera: Pick<Cartographic, 'longitude' | 'latitude' | 'height'>,
  radiusMeters: number,
  rect?: ExploreRectangle,
): void {
  const { longitude: lonRad, latitude: latRad, height } = camera
  const lonM = lonRad * radiusMeters
  const clampedLat = Math.max(-MAX_MERCATOR_LAT_RAD, Math.min(MAX_MERCATOR_LAT_RAD, latRad))
  const mercY = radiusMeters * Math.log(Math.tan(Math.PI / 4 + clampedLat / 2))
  const wrap = (value: number) => ((value % DETAIL_WRAP_M) + DETAIL_WRAP_M) % DETAIL_WRAP_M
  const anchor = material.uniforms.u_anchorMeters as Cartesian2
  anchor.x = wrap(lonM)
  anchor.y = wrap(mercY)
  const cam = material.uniforms.u_cameraGeo as Cartesian4
  const inverseRadius = 1 / Math.max(1, radiusMeters + height)
  cam.x = lonRad
  cam.y = latRad
  cam.z = inverseRadius / Math.max(1e-8, Math.cos(latRad))
  cam.w = inverseRadius

  // Subtract the mask origin before rounding to float32. The camera may
  // be outside the city while visible fragments are still inside.
  const uv = material.uniforms.cityUV as Cartesian4
  if (!rect) {
    uv.x = uv.y = uv.z = uv.w = 0
    return
  }
  uv.z = 1 / localLongitude(rect.east, rect.west)
  uv.w = 1 / (rect.north - rect.south)
  material.uniforms.citySpan = radiusMeters * (rect.north - rect.south)
  uv.x = localLongitude(lonRad, rect.west) * uv.z
  uv.y = (latRad - rect.south) * uv.w
}

/** Creates the Cesium globe material overlay (caller assigns to globe.material
 *  and restores it to undefined on cleanup). */
export function createGroundDetailMaterial(masks: GroundDetailMasks): Material {
  // Cesium caches the first Material instance of a custom fabric type and deep
  // clones its fabric on every later mount. HTMLCanvasElement/ImageBitmap cannot
  // be constructed by clone() (new HTMLCanvasElement() throws Illegal
  // constructor), so the cached template only carries clonable string
  // placeholders; the per-view canvases are assigned to the instance below.
  const material = new Material({
    fabric: {
      type: 'GroundDetail',
      uniforms: {
        detailLush: detailLush as string,
        detailDry: detailDry as string,
        detailForest: detailForest as string,
        detailSand: detailSand as string,
        detailRock: detailRock as string,
        detailSnow: detailSnow as string,
        coverMaskA: Material.DefaultImageId,
        coverMaskB: Material.DefaultImageId,
        cityMask: Material.DefaultImageId,
        cityUV: new Cartesian4(),
        citySpan: 0,
        cityInlay: new Cartesian3(),
        u_anchorMeters: new Cartesian2(0, 0),
        u_cameraGeo: new Cartesian4(),
      },
      source: GROUND_DETAIL_GLSL,
    },
  })
  material.uniforms.coverMaskA = masks.maskA as unknown as string
  material.uniforms.coverMaskB = masks.maskB as unknown as string
  return material
}

export function setCityGroundMask(material: Material, mask?: HTMLCanvasElement, inlay?: [number, number, number]) {
  material.uniforms.cityMask = (mask ?? Material.DefaultImageId) as string
  material.uniforms.cityInlay = inlay ? new Cartesian3(...inlay) : new Cartesian3()
}
