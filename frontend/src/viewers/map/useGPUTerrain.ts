/**
 * useGPUTerrain — GPU-composited layer rendering (see
 * docs/design/pipelines/map/map-system.md).
 *
 * Bake/display separation:
 *  - `The terrain worker` bakes one DataTexture PER LAYER, keyed
 *    only by DATA dependencies (elevation / mesh / cell-id map / sizing) —
 *    cached at module level so route navigation never re-bakes.
 *  - A tiny full-screen-quad pass composites the layers
 *    (base → thematic → fill → feature) into a WebGLRenderTarget, applying
 *    per-layer opacity on the GPU and real-time hillshade when enabled.
 *  - The returned display material shows the composited texture.
 *    `material.uniforms.u_colorMap.value` IS the composited texture, so the
 *    3D globe consumes it as-is.
 *
 * Opacity slider drag = uniform update + one cheap GPU composite pass — no
 * CPU re-bake (~8.4M pixels per drag event otherwise).
 *
 * Usage: call `renderComposite(renderer)` once per frame BEFORE the main
 * `renderer.render(...)`. After one warm-up render, the pass re-runs only
 * while overlay layers are active and their inputs change; when no overlay is
 * active the display samples the baked base texture directly. Per-renderer
 * composite state replaces a shared dirty flag, so pages with several
 * canvases (mobile + desktop globe layouts, two GL contexts) each refresh
 * their own framebuffer without racing.
 */

import { useMemo, useReducer, useEffect, useCallback, useRef } from 'react'
import { cubeTheme, useCubeCategories } from './cubeCategories'
import { categoryGLSL, categoryUniforms, cubeGLSL, cubeUniforms, type CubeLayer } from './cubeShader'
import type { CubeTerrain } from './cubeTerrain'
import type { TerrainSource } from './elevationSource'
import * as THREE from 'three'
import { LAKE_COLOR, FROZEN_LAKE_COLOR } from './terrainBuffers'
import { withGlobalAnisotropy } from './textureQuality'
import type { ColorMode } from './types'
import type { ScalarTexture } from './useMonthlyClimate'
import type { OverlayName } from './layerBakes'
import type { CVTMesh } from './types'
import type { CellIdMap } from './useCellIdMap'
import { DEFAULT_WATER_DEPTH_FACTOR, prepareBase, makeTexture, cachedLayers, warmClimate, releaseLayerUploads, type LayerTextures } from './layerBakes'
import { epsSmoothWidth, epsSmoothHeight } from './epsElevation'
import { epsOnlyLayers } from './epsScalarLayers'
import { sitingGLSL, sitingUniforms, waterTexture } from './sitingWater'
import type { NamingRegion, SitingWater } from '../../api/settlements'
import { useMapDisplaySettings } from '../../stores/mapDisplaySettings'
import { namingColors } from './namingRegions'
import { bakeCellLayer } from './terrainBuffers'
import { lakeGLSL, lakeUniforms } from './globalWater'
import { plateGLSL, plateUniforms } from './plateTrialDisplay'
import { migrationGLSL, migrationUniforms } from './migrationDisplay'
import { seasonalClimateLayers } from './seasonalClimate'

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------

const vertexShader = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

/** Composite pass: blend layer textures in kind z-order. */
const compositeFragmentShader = /* glsl */ `
precision highp float;
${sitingGLSL}
${cubeGLSL}
uniform sampler2D u_base;       // pre-rendered terrain picture (display raster or truth)
uniform float u_hasBase;        // 1 = use u_base as the terrain base
uniform float u_baseOp;         // terrain opacity when u_base is active
uniform sampler2D u_thematic;   // map mode (terrain / Köppen / Whittaker / NPP / cradle)
uniform sampler2D u_fill;       // plates
uniform sampler2D u_feature;    // boundaries (crust/plate)
uniform sampler2D u_coastlines; // coastline outline
uniform float u_thematicOp;
uniform sampler2D u_epsRows;
uniform sampler2D u_epsPalette;
uniform sampler2D u_epsHeightDelta;
uniform float u_epsCorrectHeight;
uniform float u_epsLogMax;
uniform vec3 u_epsGrid;        // columns, rows and first longitude in turns
uniform float u_fillOp;
uniform float u_featureOp;
uniform float u_coastlinesOp;
uniform bool u_rasterCoast;
uniform bool u_showLakes;
uniform vec3 u_lakeColor;
uniform vec3 u_frozenLakeColor;
uniform vec3 u_strokeColor;
uniform sampler2D u_elevMap;    // 16-bit packed elevation (R=hi, G=lo, B=land)
uniform vec2 u_elevSize;        // elevation texture dimensions (w, h)
uniform float u_hillshade;      // 1 = apply real-time GPU hillshade relief
varying vec2 vUv;

vec3 blendLayer(vec3 dst, vec4 src, float op) {
  float a = src.a * op;
  return mix(dst, src.rgb, a);
}

float unpackElev(vec2 uv) {
  vec4 e = texture2D(u_elevMap, uv);
  return (e.r * 255.0 * 256.0 + e.g * 255.0) / 65535.0;
}

vec4 sampleThematic(vec2 uv) {
  if (u_epsGrid.x <= 0.0) return texture2D(u_thematic, uv);
  float column = fract(uv.x - 0.5 - u_epsGrid.z) * u_epsGrid.x;
  float row = texture2D(u_epsRows, vec2(0.5, uv.y)).r;
  vec2 cell = floor(vec2(column, row));
  vec2 weight = fract(vec2(column, row));
  float west = (cell.x + 0.5) / u_epsGrid.x;
  float east = (mod(cell.x + 1.0, u_epsGrid.x) + 0.5) / u_epsGrid.x;
  float north = (cell.y + 0.5) / u_epsGrid.y;
  float south = (min(cell.y + 1.0, u_epsGrid.y - 1.0) + 0.5) / u_epsGrid.y;
  vec2 top = mix(texture2D(u_thematic, vec2(west, north)).rg, texture2D(u_thematic, vec2(east, north)).rg, weight.x);
  vec2 bottom = mix(texture2D(u_thematic, vec2(west, south)).rg, texture2D(u_thematic, vec2(east, south)).rg, weight.x);
  vec2 field = mix(top, bottom, weight.y);
  float value = field.x;
  if (u_epsCorrectHeight > 0.0) value -= field.y * texture2D(u_epsHeightDelta, uv).r;
  if (u_epsLogMax > 0.0) value = log(1.0 + max(value, 0.0) * u_epsLogMax) / log(1.0 + u_epsLogMax);
  return texture2D(u_epsPalette, vec2(clamp(value, 0.0, 1.0), 0.5));
}

void main() {
  // Neutral dark background — visible when no thematic is active.
  vec3 color = vec3(0.12, 0.16, 0.22);
  if (uCubeSize > 0.) color = cubeColor(vUv);
  else if (u_hasBase > 0.5) {
    // The base picture (display raster or baked elevation truth) already
    // carries terrain colour and its coastline, so it replaces the terrain
    // thematic bake.  Other thematic modes (land/sea, Köppen, biome, monthly
    // fields) still composite on top: the terrain thematic is switched off by
    // u_thematicOp = 0 in that case.
    color = mix(color, texture2D(u_base, vUv).rgb, u_baseOp);
  }
  vec4 coast = texture2D(u_coastlines, vUv);
  vec4 thematic = sampleThematic(vUv);
  if (u_showLakes) {
    // Substitute the lake before applying opacity so the climate class
    // underneath cannot show through a partially transparent lake.
    thematic = mix(thematic, vec4(u_lakeColor, 1.0), coast.g);
    thematic = mix(thematic, vec4(u_frozenLakeColor, 1.0), coast.b);
  }
  color = blendLayer(color, thematic, u_thematicOp);
  if (u_hillshade > 0.5) {
    vec2 texel = 1.0 / max(u_elevSize, vec2(1.0));
    float eL = unpackElev(vec2(fract(vUv.x - texel.x), vUv.y));
    float eR = unpackElev(vec2(fract(vUv.x + texel.x), vUv.y));
    float eD = unpackElev(vec2(vUv.x, clamp(vUv.y - texel.y, 0.0, 1.0)));
    float eU = unpackElev(vec2(vUv.x, clamp(vUv.y + texel.y, 0.0, 1.0)));
    float cosLat = max(0.18, cos((vUv.y - 0.5) * 3.14159265));
    float zScale = 38.0;
    float dzdx = (eR - eL) * zScale / cosLat;
    float dzdy = (eU - eD) * zScale;
    vec3 n = normalize(vec3(-dzdx, -dzdy, 1.0));
    // NW 315 deg azimuth, 45 deg altitude light source
    vec3 light = normalize(vec3(-0.5, 0.5, 0.70710678));
    float shade = clamp(dot(n, light), 0.0, 1.0);
    float isLand = texture2D(u_elevMap, vUv).b;
    float strength = mix(0.22, 0.58, isLand);
    color *= (1.0 - strength * (1.0 - shade));
  }
  color = blendLayer(color, texture2D(u_fill, vUv), u_fillOp);
  color = blendLayer(color, texture2D(u_feature, vUv), u_featureOp);
  color = mix(color, u_strokeColor, (u_rasterCoast ? coast.r : coast.a) * u_coastlinesOp);
  if (u_waterSize.z > 0.0) color = sitingColor(vUv, color);
  gl_FragColor = vec4(color, 1.0);
}
`

/**
 * Display pass: show the active colour source (+ optional day/night).
 * u_useComposite = 0 → sample the baked base texture DIRECTLY when no overlay
 * layer is active (the common "plain elevation map" view): zero per-frame
 * composite cost.  u_useComposite = 1 → sample the FBO-composited texture
 * when overlays are active.
 */
const displayFragmentShader = /* glsl */ `
precision highp float;
uniform sampler2D u_colorMap;    // FBO-composited texture (overlays active)
${migrationGLSL}
${plateGLSL}
${lakeGLSL}
${cubeGLSL}
${categoryGLSL}
uniform sampler2D u_directBase;  // baked base texture (no overlays)
uniform float u_useComposite;
uniform float u_sunLonRad;  // subsolar longitude (radians)
uniform float u_sunDecRad;  // solar declination (radians)
uniform float u_dayNight;   // 0 = off, 1 = on
varying vec2 vUv;
void main() {
  vec4 color = u_useComposite > 0.5
    ? texture2D(u_colorMap, vUv)
    : texture2D(u_directBase, vUv);
  color.rgb = fieldColor(vUv, color.rgb);
  color.rgb = categoryColor(vUv, color.rgb);
  if (uCategoryBase || uScalarActive || uCubeSize > 0.) color.a = 1.;
  if (uCandidateOpacity > 0.) color.rgb = candidateTint(vUv, color.rgb);
  if (uYear >= 0.) color.rgb = migrationTint(vUv, color.rgb);
  if (uLakeOpacity > 0.) color.rgb = lakeTint(vUv, color.rgb);
  if (u_dayNight > 0.5) {
    // vUv -> geographic (PlaneGeometry + compositing target flipY=false):
    //   lon = vUv.x*360 - 180, lat = vUv.y*180 - 90
    float lonRad = vUv.x * 6.28318530718 - 3.14159265359;
    float latRad = vUv.y * 3.14159265359 - 1.57079632679;
    float h = lonRad - u_sunLonRad;
    float cz = sin(latRad) * sin(u_sunDecRad)
             + cos(latRad) * cos(u_sunDecRad) * cos(h);
    // Twilight smoothstep + cool night tint — mirrors solar.ts constants.
    float t = smoothstep(-0.1, 0.1, cz);
    vec3 night = color.rgb * vec3(0.16, 0.20, 0.34);
    if (u_dayNight > 1.5) night = night * vec3(.10, .16, .26) + vec3(.001, .002, .005);
    color.rgb = mix(night, color.rgb, t);
  }
  gl_FragColor = color;
  #include <colorspace_fragment>
}
`

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

/** Shared 1×1 fully-transparent texture — the no-data fallback for layers
 *  whose data is loaded separately from the main bake (e.g. UCC). */
let _emptyTex: THREE.DataTexture | null = null
function emptyTexture(): THREE.DataTexture {
  if (!_emptyTex) {
    _emptyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1)
    _emptyTex.needsUpdate = true
  }
  return _emptyTex
}

// Three's globe material supplies vMapUv only with a 2D map. The shader
// replaces its colour with the native field. Width 1 denotes a pending bake.
let anchor: THREE.DataTexture | undefined
function cubeMapAnchor() {
  if (!anchor) {
    anchor = new THREE.DataTexture(new Uint8Array(8).fill(255), 2, 1)
    anchor.needsUpdate = true
  }
  return anchor
}

interface UseGPUTerrainOptions {
  elevation: Float32Array | null
  width: number
  height: number
  terrainSource?: TerrainSource
  meshWidth?: number
  meshHeight?: number
  seaLevel: number
  elevMinM?: number
  elevMaxM?: number
  /** Per-layer opacity: { terrain: 0-1, landsea: 0-1, plates: 0-1, boundaries: 0-1 } */
  layers?: Record<ColorMode, number>
  hillshadeStrength?: number
  waterDepthFactor?: number
  cvtMesh?: CVTMesh | null
  nativePlates?: CubeLayer['nativePlates']
  cellIdMap?: CellIdMap | null
  yearlyData?: import('../../api/yearlyClimate').YearlyClimateData | null
  scalarThematic?: ScalarTexture | null
  namingRegions?: NamingRegion[]
  sitingWater?: SitingWater
  koppenTexture?: THREE.DataTexture | null
  /** UCC classification thematic texture (UCC-01 step 4a), baked by the caller
   *  from `bakeUccLayer`.  Null while the yearly file is missing or predates
   *  the classification fields — the layer then degrades to transparent. */
  uccTexture?: THREE.DataTexture | null
  /** Flip texture horizontally. Set true for SphereGeometry (Three.js sphere
   *  UV u=0 maps to lon=+180°, mirroring the equirectangular convention).
   *  Set false for PlaneGeometry (2D map, u=0 = left = lon=-180°). */
  flipHorizontal?: boolean
  /** Subsolar longitude in radians — drives the day/night overlay. */
  sunLonRad?: number
  /** Solar declination in radians — drives the day/night overlay. */
  sunDecRad?: number
  /** 2 = dim the night behind settlement lights, 1 = ordinary twilight, 0 = off. */
  dayNight?: number
  /** Phone layout: smaller textures and no full-resolution coastline bake. */
  lowMemory?: boolean
  /** Pre-rendered terrain picture: the L1 display colour (backend raster) or
   *  the baked elevation truth.  When present it is the base terrain texture;
   *  overlays still composite at the baked (4K) size. */
  cube?: CubeTerrain | null
  baseImage?: THREE.Texture | null
  /** Real-time GPU hillshade relief over the active terrain/thematic map. */
  hillshade?: boolean
  /** Optional higher-resolution elevation raster (e.g. 8K truth) for hillshade. */
  reliefRaster?: { data: Float32Array; width: number; height: number; minM: number; maxM: number } | null
}

/** Internal composite state (one per bake/size). */
interface CompositeState {
  target: THREE.WebGLRenderTarget
  compMat: THREE.ShaderMaterial
  displayMat: THREE.ShaderMaterial
  scene: THREE.Scene
  camera: THREE.OrthographicCamera
  quad: THREE.Mesh
}

export interface GPUTerrainResult {
  directCube: CubeLayer | null
  /** Display material for the equirectangular path. Null when no elevation
   *  data is available. */
  material: THREE.ShaderMaterial | null
  /** Texture to sample for the 3D globe: the FBO composite while
   *  overlays are active, otherwise the plain baked base texture. */
  texture: THREE.Texture | null
  /** Composite pass — call once per frame before the main render. No-op while
   *  no overlay layer is active; safe to call from multiple canvases. */
  renderComposite: (renderer: THREE.WebGLRenderer) => void
  /** Idle-time pre-bake + GPU upload of the common overlays. */
  warmOverlays: (renderer: THREE.WebGLRenderer) => (() => void) | undefined
}

/** Overlay textures needed for the currently visible layers. */
function neededOverlays(layers: Record<string, number | undefined>): ReadonlySet<OverlayName> {
  const needed = new Set<OverlayName>()
  const add = (layer: string, texture: OverlayName) => {
    if ((layers[layer] ?? 0) > 0) needed.add(texture)
  }
  add('koppen', 'koppen')
  add('plates', 'plates')
  add('boundaries', 'boundaries')
  add('biomes', 'biomes')
  add('npp', 'npp')
  add('domesticable', 'domesticable')
  add('habitable', 'habitable')
  add('agriculture', 'agriculture')
  add('soil', 'soil')
  add('provinces', 'provinces')
  add('temperature', 'temperature')
  add('precipitation', 'precipitation')
  add('temperatureError', 'temperatureError')
  add('precipitationError', 'precipitationError')
  add('pressure', 'pressure')
  add('pressureError', 'pressure')
  add('slp', 'slp')
  return needed
}

export default function useGPUTerrain({
  elevation,
  width,
  height,
  terrainSource,
  meshWidth,
  meshHeight,
  seaLevel,
  elevMinM = -11000,
  elevMaxM = 9000,
  layers = { satellite: 0, terrain: 1, landsea: 0, plates: 0, boundaries: 0, coastlines: 1, koppen: 0, ucc: 0, currents: 0, winds: 0, windSpeed: 0, biomes: 0, npp: 0, domesticable: 0, soil: 0, provinces: 0, temperature: 0, precipitation: 0, temperatureError: 0, precipitationError: 0, pressureError: 0, windError: 0, currentError: 0, pressure: 0, slp: 0, habitable: 0, agriculture: 0, namingRegions: 0, settlements: 0, roads: 0, shipping: 0, districts: 0, rivers: 0,
    temperatureRange: 0, driestMonthPrecipitation: 0, epsClouds: 0, epsMoisture: 0, epsIce: 0, epsRadiation: 0, epsSurfaceEnergy: 0 },
  waterDepthFactor = DEFAULT_WATER_DEPTH_FACTOR,
  cvtMesh,
  nativePlates,
  cellIdMap, yearlyData,
  scalarThematic = null,
  namingRegions,
  sitingWater,
  koppenTexture = null,
  uccTexture = null,
  flipHorizontal = false,
  sunLonRad = 0,
  sunDecRad = 0,
  dayNight = 0,
  lowMemory = false,
  cube = null,
  baseImage = null,
  hillshade = false,
  reliefRaster = null,
}: UseGPUTerrainOptions): GPUTerrainResult {
  useEffect(() => () => {
    releaseLayerUploads()
    _emptyTex?.dispose()
    anchor?.dispose()
  }, [])
  useEffect(() => () => baseImage?.dispose(), [baseImage])

  // --- Bake per-layer textures (DATA-driven only; opacity-independent) ---
  const rasterClass = !!((layers.koppen && koppenTexture) || (layers.ucc && uccTexture))
  const grid = !!cvtMesh?.grid
  const needed = useMemo(() => {
    const result = new Set(neededOverlays(layers))
    if (koppenTexture) result.delete('koppen')
    if (grid) {
      result.delete('plates')
      result.delete('boundaries')
    }
    return result
  }, [layers, grid, koppenTexture])
  const showWater = useMapDisplaySettings(s => s.showSitingWater)
  const visibleWater = showWater && layers.settlements > 0 ? sitingWater : undefined
  // While the grid downloads, the terrain cube already provides the whole base.
  // Only legacy meshes need a composite target for a plate or crust overlay.
  const legacyOverlay = cvtMesh && !cvtMesh.grid && (layers.plates || layers.boundaries || visibleWater)
  const scalar = scalarThematic?.cubeField
  const scalarOpacity = scalar && scalarThematic ? layers[scalarThematic.layer] : 0
  const cubeOnly = !!scalar || (grid && !rasterClass && !!cubeTheme(layers)) || (!!cube && !legacyOverlay)
  const cubeLayer = useMemo(() => cube ? { cube, coast: !!layers.coastlines,
    relief: hillshade, landsea: !!layers.landsea } : null, [cube, layers.coastlines, layers.landsea, hillshade])
  const inputs = useMemo(() => {
    if (cubeOnly) return null
    if (!elevation || width <= 0 || height <= 0) return null
    return {
      elevation, width, height, seaLevel, elevMinM, elevMaxM,
      waterDepthFactor, flipHorizontal, cvtMesh, cellIdMap, terrainSource, meshWidth, meshHeight,
      lowMemory,
    }
  }, [cubeOnly, elevation, width, height, seaLevel, elevMinM, elevMaxM, waterDepthFactor, flipHorizontal,
      cvtMesh, cellIdMap, terrainSource, meshWidth, meshHeight, lowMemory])
  const [revision, refresh] = useReducer(n => n + 1, 0)
  useEffect(() => inputs ? prepareBase(inputs, refresh) : undefined, [inputs])
  const baked = useMemo(() => inputs ? cachedLayers(inputs, needed) : null, [inputs, needed, revision])

  // Keep the native grid mounted while the raster coast mask is baking.
  // Swapping to a null base here would tear down the globe and its camera.
  const categories = useCubeCategories(cvtMesh, layers, seaLevel, rasterClass && !!baked, yearlyData, namingRegions)
  const water = useMemo(() => visibleWater ? waterTexture(visibleWater) : null, [visibleWater])
  useEffect(() => () => water?.texture.dispose(), [water])
  const namingView = useMapDisplaySettings(s => s.namingView)
  const visibleRegions = layers.namingRegions > 0 ? namingRegions : undefined
  const namingTexture = useMemo(() => {
    if (categories?.standalone || !visibleRegions?.length || !cellIdMap) return null
    const w = meshWidth ?? width
    const h = meshHeight ?? height
    if (!w || !h || cellIdMap.length !== w * h) return null
    const pixels = bakeCellLayer(namingColors(visibleRegions, namingView), w, h, cellIdMap, flipHorizontal)
    return makeTexture(pixels, w, h, { nearestMag: true })
  }, [categories?.standalone, visibleRegions, namingView, cellIdMap, meshWidth, meshHeight, width, height, flipHorizontal])
  useEffect(() => () => namingTexture?.dispose(), [namingTexture])

  // Pack elevation into a 16-bit RGBA8 DataTexture (R=hi, G=lo, B=land) only
  // while real-time GPU hillshade is enabled; disposed immediately when off.
  const elevTexture = useMemo(() => {
    if (!hillshade || cube || scalar || categories?.standalone) return null
    const src = reliefRaster?.data ?? elevation
    const w = reliefRaster?.width ?? width
    const h = reliefRaster?.height ?? height
    const minM = reliefRaster?.minM ?? elevMinM
    const maxM = reliefRaster?.maxM ?? elevMaxM
    if (!src || w <= 1 || h <= 1 || src.length < w * h) return null
    const span = maxM - minM || 1
    const buf = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      const srcRow = (h - 1 - y) * w
      const dstRow = y * w * 4
      for (let x = 0; x < w; x++) {
        const norm = Math.max(0, Math.min(1, src[srcRow + x]))
        const q = Math.round(norm * 65535)
        const di = dstRow + x * 4
        buf[di] = (q >> 8) & 255
        buf[di + 1] = q & 255
        buf[di + 2] = minM + norm * span > seaLevel ? 255 : 0
        buf[di + 3] = 255
      }
    }
    const tex = new THREE.DataTexture(buf as unknown as BufferSource, w, h, THREE.RGBAFormat)
    tex.wrapS = THREE.RepeatWrapping
    tex.wrapT = THREE.ClampToEdgeWrapping
    tex.minFilter = THREE.LinearFilter
    tex.magFilter = THREE.LinearFilter
    tex.colorSpace = THREE.NoColorSpace
    withGlobalAnisotropy(tex)
    tex.needsUpdate = true
    return { tex, w, h }
  }, [categories?.standalone, scalar, cube, hillshade, reliefRaster, elevation, width, height, elevMinM, elevMaxM, seaLevel])

  useEffect(() => {
    return () => { elevTexture?.tex.dispose() }
  }, [elevTexture])

  const scalarRaster = scalar ? null : scalarThematic?.texture.image
  const overrideWidth = Math.max(scalarRaster?.width ?? 0, koppenTexture?.image.width ?? 0)
  const overrideHeight = Math.max(scalarRaster?.height ?? 0, koppenTexture?.image.height ?? 0)
  const bakedWidth = baked?.terrainThematic.image.width ?? 0
  const bakedHeight = baked?.terrainThematic.image.height ?? 0
  const hasBaked = baked !== null
  const direct = cubeOnly || (!hasBaked && (!!cubeLayer || !!categories?.standalone))
  const directCube = useMemo<CubeLayer | null>(() => {
    if (!categories && !direct) return null
    return {
      cube: direct && !categories?.standalone ? cube : null,
      categories, nativePlates, scalar, scalarOpacity, coast: !!layers.coastlines, relief: hillshade,
      landsea: !!layers.landsea, water: direct ? water : null,
    }
  }, [categories, nativePlates, scalar, scalarOpacity, direct, cube, layers.coastlines, layers.landsea, hillshade, water])
  const smoothEps = Boolean(scalarThematic?.epsSmooth)
  const targetWidth = smoothEps ? epsSmoothWidth : Math.max(bakedWidth, overrideWidth)
  const targetHeight = smoothEps ? epsSmoothHeight : Math.max(bakedHeight, overrideHeight)
  // Latest baked textures for initialization only.  Layer switches replace the
  // baked object on every switch; depending on it here would recreate the
  // 4096×2048 render target and both materials each time (hundreds of ms).
  // Re-creation is keyed on the data size instead; the layer effect below
  // pushes new textures into the stable uniforms.
  const bakedRef = useRef<LayerTextures | null>(baked)
  bakedRef.current = baked

  // --- Composite target + materials (one per target size) ---
  const composite = useMemo<CompositeState | null>(() => {
    const b = bakedRef.current
    if (!direct && (!hasBaked || !b || !bakedWidth || !bakedHeight)) return null

    const target = new THREE.WebGLRenderTarget(targetWidth || 1, targetHeight || 1, {
      depthBuffer: false,
      stencilBuffer: false,
    })
    target.texture.wrapS = THREE.RepeatWrapping
    target.texture.wrapT = THREE.ClampToEdgeWrapping
    target.texture.flipY = false
    // The composite target is much larger than the canvas. Without mipmaps a
    // one-pixel coastline is sampled sparsely when the map is zoomed out and
    // reads as a dashed line.
    target.texture.generateMipmaps = true
    target.texture.minFilter = THREE.LinearMipmapLinearFilter
    withGlobalAnisotropy(target.texture)
    // Composite target stores linear RGB (sampled from sRGB inputs in WebGL2
    // without sRGB-encoding the FBO output), so downstream materials/shaders
    // receive true linear values without double-gamma darkening.
    target.texture.colorSpace = THREE.LinearSRGBColorSpace

    const compMat = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader: compositeFragmentShader,
      uniforms: {
        ...sitingUniforms(),
        ...cubeUniforms(),
        u_base: { value: baseImage ?? b?.terrainThematic ?? emptyTexture() },
        u_hasBase: { value: baseImage ? 1 : 0 },
        u_baseOp: { value: layers.terrain ?? 1 },
        u_thematic: { value: b?.terrainThematic ?? emptyTexture() },
        u_epsRows: { value: null },
        u_epsPalette: { value: null },
        u_epsHeightDelta: { value: null },
        u_epsCorrectHeight: { value: 0 },
        u_epsLogMax: { value: 0 },
        u_epsGrid: { value: new THREE.Vector3() },
        u_fill: { value: b?.plates ?? emptyTexture() },
        u_feature: { value: b?.boundaries ?? emptyTexture() },
        u_coastlines: { value: b?.coastlines ?? emptyTexture() },
        u_thematicOp: { value: baseImage ? 0 : (layers.terrain ?? 1) },
        u_fillOp: { value: layers.plates ?? 0 },
        u_featureOp: { value: layers.boundaries ?? 0 },
        u_rasterCoast: { value: false },
        u_showLakes: { value: false },
        u_strokeColor: { value: new THREE.Color(0x141414) },
        u_lakeColor: { value: new THREE.Color().setRGB(...LAKE_COLOR).multiplyScalar(1 / 255).convertSRGBToLinear() },
        u_frozenLakeColor: { value: new THREE.Color().setRGB(...FROZEN_LAKE_COLOR).multiplyScalar(1 / 255).convertSRGBToLinear() },
        u_coastlinesOp: { value: layers.coastlines ?? 1 },
        u_elevMap: { value: b?.terrainThematic ?? emptyTexture() },
        u_elevSize: { value: new THREE.Vector2(1, 1) },
        u_hillshade: { value: 0 },
      },
      depthTest: false,
      depthWrite: false,
    })

    const scene = new THREE.Scene()
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compMat)
    scene.add(quad)

    const displayMat = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader: displayFragmentShader,
      uniforms: {
        u_colorMap: { value: target.texture },
        ...migrationUniforms(),
        ...plateUniforms(),
        ...lakeUniforms(),
        ...cubeUniforms(),
        ...categoryUniforms(),
        u_directBase: { value: direct ? emptyTexture() : baseImage ?? b?.terrainWithCoastlines ?? emptyTexture() },
        u_useComposite: { value: 0 },
        u_sunLonRad: { value: sunLonRad },
        u_sunDecRad: { value: sunDecRad },
        u_dayNight: { value: dayNight },
      },
      side: THREE.DoubleSide,
    })

    return { target, compMat, displayMat, scene, camera, quad }
    // Sun intentionally excluded from deps: updated via the effect below.
  }, [direct, hasBaked, bakedWidth, bakedHeight, targetWidth, targetHeight])

  // --- Layer-derived state (recomputed on every opacity/base change) ---
  // needsFboForGlobe: substantive overlays that require the FBO composite.
  // The coastline feature layer is pre-baked into a dedicated globe texture at
  // bake time, avoiding the FBO colour-space round-trip issue with
  // MeshStandardMaterial's PBR pipeline on the 3D globe.
  // Terrain relief only applies on satellite imagery and terrain elevation layers.
  const isReliefLayer = (layers.satellite ?? 0) > 0 || (layers.terrain ?? 0) > 0
  const hillshadeActive = Boolean(hillshade && elevTexture && isReliefLayer)
  const needsFboForGlobe =
    !!water ||
    hillshadeActive ||
    layers.namingRegions > 0 || (layers.koppen ?? 0) > 0 || (layers.ucc ?? 0) > 0 || (layers.landsea ?? 0) > 0 ||
    (layers.plates ?? 0) > 0 || (layers.boundaries ?? 0) > 0 ||
    (layers.biomes ?? 0) > 0 || (layers.npp ?? 0) > 0 ||
    (layers.domesticable ?? 0) > 0 ||
    (layers.habitable ?? 0) > 0 || (layers.agriculture ?? 0) > 0 ||
    (layers.soil ?? 0) > 0 || (layers.provinces ?? 0) > 0 ||
    (layers.temperature ?? 0) > 0 || (layers.precipitation ?? 0) > 0 || (layers.windSpeed ?? 0) > 0 ||
    (layers.temperatureError ?? 0) > 0 || (layers.precipitationError ?? 0) > 0 ||
    (layers.pressure ?? 0) > 0 || (layers.pressureError ?? 0) > 0 ||
    (layers.slp ?? 0) > 0 || [...epsOnlyLayers, ...seasonalClimateLayers].some(layer => (layers[layer] ?? 0) > 0)
  const coastOpacity = layers.coastlines ?? 1
  const terrainOpacity = Math.max(layers.satellite ?? 0, layers.terrain ?? 0)
  const overlayActive = needsFboForGlobe
    || (coastOpacity > 0 && coastOpacity < 1)
    || (terrainOpacity > 0 && terrainOpacity < 1)

  // Dispose composite resources when they are replaced / on unmount.
  useEffect(() => {
    return () => {
      if (!composite) return
      composite.target.dispose()
      composite.compMat.dispose()
      composite.displayMat.dispose()
      composite.quad.geometry.dispose()
    }
  }, [composite])

  // --- Layer opacities → uniforms (no re-bake) ---
  // Composite uniforms change independently of the textures; bump a version so
  // the dirty check in renderComposite notices and re-renders the FBO.  Without
  // it a layer switch can leave the target holding the previous composite.
  const uniformVersion = useRef(0)
  useEffect(() => {
    if (!composite) return
    Object.assign(composite.displayMat.uniforms, cubeUniforms(directCube), categoryUniforms(directCube))
    if (!baked) {
      composite.displayMat.uniforms.u_useComposite.value = 0
      return
    }
    const u = composite.compMat.uniforms
    Object.assign(u, cubeUniforms(cubeLayer))

    // Determine active thematic texture: terrain (default), landsea, Köppen, biomes, NPP, domesticable
    const thematicLayers: [ColorMode, THREE.DataTexture][] = [
      // These overlays have no baked counterpart. Keep them above the active terrain base.
      ...seasonalClimateLayers.map<[ColorMode, THREE.DataTexture]>(layer => [layer, emptyTexture()]),
      ['namingRegions', namingTexture ?? emptyTexture()],
      ['koppen', koppenTexture ?? baked.koppen],
      ['ucc', uccTexture ?? emptyTexture()],
      ['biomes', baked.biomes],
      ['npp', baked.npp],
      ['domesticable', baked.domesticable],
      ['habitable', baked.habitable],
      ['agriculture', baked.agriculture],
      ['soil', baked.soil],
      ['provinces', baked.provinces],
      ['temperature', baked.temperature],
      ['windSpeed', emptyTexture()],
      ['precipitation', baked.precipitation],
      ['temperatureError', baked.temperatureError],
      ['precipitationError', baked.precipitationError],
      ['pressureError', emptyTexture()],
      ['pressure', baked.pressure],
      ['slp', baked.slp],
      ...epsOnlyLayers.map<[ColorMode, THREE.DataTexture]>(layer => [layer, emptyTexture()]),
      ['landsea', baked.landseaThematic],
      ['terrain', baked.terrainThematic],
    ]
    let activeThematic = baked.terrainThematic
    let thematicOp = 1.0  // default: terrain on
    for (const [layer, tex] of thematicLayers) {
      const op = layers[layer]
      if ((op ?? 0) > 0) {
        activeThematic = scalarThematic?.layer === layer ? scalarThematic.texture : tex
        thematicOp = op ?? 0
        // A lazily baked overlay may still be a 1×1 placeholder; keep the
        // terrain visible instead of compositing onto the dark background.
        if (((activeThematic.image as { width?: number } | undefined)?.width ?? 0) <= 1) {
          activeThematic = baked.terrainThematic
          thematicOp = 1
        }
        break
      }
    }
    u.u_water.value = water?.texture ?? null
    if (water) {
      u.u_waterSize.value.copy(water.size)
      u.u_waterBasis.value = water.basis
    } else u.u_waterSize.value.set(0, 0, 0)
    u.u_base.value = baseImage ?? baked.terrainThematic
    u.u_hasBase.value = baseImage ? 1 : 0
    u.u_baseOp.value = terrainOpacity
    u.u_thematic.value = activeThematic
    const epsSmooth = activeThematic === scalarThematic?.texture ? scalarThematic.epsSmooth : undefined
    u.u_epsRows.value = epsSmooth?.rows ?? null
    u.u_epsPalette.value = epsSmooth?.palette ?? null
    u.u_epsHeightDelta.value = epsSmooth?.heightDelta ?? null
    u.u_epsCorrectHeight.value = Number(Boolean(epsSmooth?.heightDelta))
    u.u_epsLogMax.value = epsSmooth?.logMax ?? 0
    u.u_epsGrid.value.set(epsSmooth?.columns ?? 0, epsSmooth?.latitudes ?? 0, epsSmooth?.firstLongitudeTurns ?? 0)
    // The base picture is the terrain base when present; only blend the
    // thematic texture for an actual overlay mode, never the terrain bake.
    u.u_thematicOp.value =
      baseImage && activeThematic === baked.terrainThematic ? 0 : thematicOp
    if (cubeLayer) u.u_thematicOp.value = 0
    u.u_fill.value = baked.plates
    u.u_feature.value = baked.boundaries
    u.u_coastlines.value = baked.coastlines
    u.u_rasterCoast.value = Boolean(baked.coastlines.userData.dualCoast && activeThematic.userData.rasterCoast)
    u.u_showLakes.value = u.u_rasterCoast.value && !!activeThematic.userData.showLakes
    u.u_fillOp.value = categories ? 0 : layers.plates ?? 0
    u.u_featureOp.value = categories ? 0 : layers.boundaries ?? 0
    const isBasePicture = Boolean(baseImage) && activeThematic === baked.terrainThematic
    u.u_coastlinesOp.value = isBasePicture || cubeLayer ? 0 : coastOpacity
    u.u_elevMap.value = elevTexture?.tex ?? baked.terrainThematic
    u.u_elevSize.value.set(elevTexture?.w ?? 1, elevTexture?.h ?? 1)
    u.u_hillshade.value = hillshadeActive && activeThematic === baked.terrainThematic ? 1 : 0
    const d = composite.displayMat.uniforms
    d.u_useComposite.value = overlayActive ? 1 : 0
    d.u_directBase.value = baseImage
      ?? (coastOpacity > 0 ? baked.terrainWithCoastlines : baked.terrainThematic)
    // Minification: NearestFilter when cell layers are visible (crisp cell edges
    // when zoomed out), LinearFilter for smooth terrain-only view.
    // Keep mipmap filtering: the target is much larger than the canvas and a
    // Nearest/Linear minification drops the one-pixel coastline into dashes.
    composite.target.texture.minFilter = THREE.LinearMipmapLinearFilter
    composite.target.texture.magFilter = activeThematic === koppenTexture ? THREE.NearestFilter : THREE.LinearFilter
    uniformVersion.current++
  }, [composite, cubeLayer, directCube, categories, baked, layers, overlayActive, coastOpacity, terrainOpacity, scalarThematic,
      water, namingTexture, koppenTexture, uccTexture, baseImage, elevTexture, hillshadeActive])

  // --- Sun uniforms on the display material (smooth slider, no re-composite) ---
  useEffect(() => {
    if (!composite) return
    composite.displayMat.uniforms.u_sunLonRad.value = sunLonRad
    composite.displayMat.uniforms.u_sunDecRad.value = sunDecRad
    composite.displayMat.uniforms.u_dayNight.value = dayNight
  }, [composite, sunLonRad, sunDecRad, dayNight])

  // --- Composite pass — consumers call it once per frame, before the main render. ---
  // Re-composites only while overlay layers are active (one fullscreen quad,
  // ~0.1–0.5 ms); the first call also runs once for shader warm-up. With no
  // overlays the display samples the baked base texture directly. No shared
  // dirty flag: GlobeViewerPage keeps mobile+desktop canvases mounted (two GL
  // contexts), and a single flag cleared by one would leave the other's
  // framebuffer stale.
  const lastComposite = useRef<{
    target: THREE.WebGLRenderTarget; baked: typeof baked; layers: typeof layers
    scalar: typeof scalarThematic; naming: typeof namingTexture; koppen: typeof koppenTexture; ucc: typeof uccTexture
    version: number
  } | null>(null)
  const renderComposite = useCallback(
    (renderer: THREE.WebGLRenderer) => {
      if (!composite || !baked) return
      // Warm-up: render the pass once at mount so its shader compiles (and the
      // target allocates) while the map is still loading, not on the first
      // layer switch.
      if (!overlayActive && lastComposite.current !== null) return
      const previous = lastComposite.current
      if (previous && previous.target === composite.target && previous.baked === baked &&
        previous.layers === layers && previous.scalar === scalarThematic &&
        previous.naming === namingTexture && previous.koppen === koppenTexture && previous.ucc === uccTexture &&
        previous.version === uniformVersion.current) {
        return
      }
      lastComposite.current = { target: composite.target, baked, layers, scalar: scalarThematic,
        naming: namingTexture, koppen: koppenTexture, ucc: uccTexture, version: uniformVersion.current }
      // The composite pass is just layer blending, not a final render.  Disable
      // tone mapping so the composite blends the raw layer colours unchanged;
      // colour space is handled symmetrically by the sRGB target + sRGB sources.
      const prevTM = renderer.toneMapping
      const prevExp = renderer.toneMappingExposure
      renderer.toneMapping = THREE.NoToneMapping
      renderer.toneMappingExposure = 1.0
      renderer.setRenderTarget(composite.target)
      renderer.render(composite.scene, composite.camera)
      renderer.setRenderTarget(null)
      renderer.toneMapping = prevTM
      renderer.toneMappingExposure = prevExp
    },
    [composite, overlayActive, baked, layers, scalarThematic, namingTexture, koppenTexture, uccTexture],
  )

  const warmOverlays = useCallback((renderer: THREE.WebGLRenderer) =>
    inputs ? warmClimate(inputs, renderer) : undefined, [inputs, revision])

  /** The texture consumers (3D globe) should sample: the FBO
   *  composite while substantive overlays (Köppen, plates, biomes, etc.) are
   *  active, otherwise a pre-baked texture incorporating the coastline feature
   *  layer at its current binary on/off state.  Feature layers avoid the FBO
   *  for the globe because its MeshStandardMaterial PBR pipeline has a known
   *  colour-space round-trip issue. */

  // R3F tags RGBA8 material maps as sRGB. Never bind a numeric LUT
  // (satellite offsets and weights) as a colour map, even as a UV anchor.
  const texture: THREE.Texture | null = !baked
    ? (directCube?.cube || scalar || categories?.standalone ? cubeMapAnchor() : null)
    : needsFboForGlobe
      ? (composite?.target.texture ?? null)
      : baseImage
        ? baseImage
        : coastOpacity > 0
          ? baked.terrainWithCoastlines
          : baked.terrainThematic

  return { directCube, material: composite?.displayMat ?? null, texture, renderComposite, warmOverlays }
}
