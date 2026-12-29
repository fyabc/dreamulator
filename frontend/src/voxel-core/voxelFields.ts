/**
 * Voxel field computation — chunk-local given a halo patch + window scalars.
 *
 * Only `computeWindowScalars` needs the whole window (max elevation, land percentile,
 * climate cold-min). Everything else is chunk-local: a halo patch of elevation /
 * climate / hydrology plus the window scalars reproduces the MC raster stage
 * (minecraft_export.py:911–1064) bit-for-bit for the chunk interior. Noise lattices
 * use global coordinates so any patch matches the whole-window grid.
 */

import { recipe, BLK, BIOME } from './voxelRecipe.ts'
import { fbmValueNoise2D, rintHalfEven } from './voxelNoise.ts'
import { climateBiomeIds } from './voxelClimate.ts'
import { vegetationOverlays } from './voxelVegetation.ts'

export interface WindowScalars {
  vScale: number
  maxY: number
  baseLandY: number
  /** Elevation-based snowline (used for biome snowy_slopes + conifer belt + initial snow). */
  effSnowline: number
  coniferY: number
  /** Climate snowline override (lowest freezing elevation); null when no climate. */
  climateSnowline: number | null
  blocksX: number
  blocksZ: number
  hM: number
  beachBand: number
}

export interface WindowScalarsInput {
  spanKm: number
  spanKmY?: number
  vScale?: number
  maxExaggeration?: number
  tall?: boolean
  realScale?: boolean
  snowlineY?: number
  temp?: ArrayLike<number> | null
}

/** Whole-window scalars. `elev` is the full window raster (row-major [z,x], metres). */
export function computeWindowScalars(
  elev: ArrayLike<number>,
  blocksZ: number,
  blocksX: number,
  input: WindowScalarsInput,
): WindowScalars {
  const v = recipe.vScale
  const sn = recipe.snowline
  const maxExaggeration = input.maxExaggeration ?? v.maxExaggeration
  let maxElev = v.maxElevFloor
  for (let i = 0; i < elev.length; i++) if (elev[i] > maxElev) maxElev = elev[i]
  const useTall = input.tall ?? false
  let vScale: number
  if (input.realScale) {
    vScale = 1
  } else if (input.vScale !== undefined && input.vScale > 0) {
    vScale = input.vScale
  } else {
    const targetSpan = useTall ? v.tallTargetSpan : v.targetSpan
    vScale = Math.max(v.min, maxElev / targetSpan)
    if (input.spanKm > 0 && maxExaggeration > 0) {
      vScale = Math.max(vScale, (input.spanKm * 1000 / blocksX) / maxExaggeration)
    }
  }
  const maxY = useTall ? recipe.tallMaxY : recipe.defaultMaxY
  const sea = recipe.seaLevelY
  // surf_y over the whole window for the land percentile + peak.
  const landYs: number[] = []
  let peakY = -Infinity
  for (let i = 0; i < elev.length; i++) {
    let sy = rintHalfEven(sea + elev[i] / vScale)
    sy = Math.min(Math.max(sy, recipe.minY + 6), maxY - 12)
    if (elev[i] < 0) sy = Math.min(sy, sea - 1)
    if (sy > peakY) peakY = sy
    if (sy > sea) landYs.push(sy)
  }
  landYs.sort((a, b) => a - b)
  const baseLandY = landYs.length > 0 ? percentileSorted(landYs, sn.landPercentile) : sea
  const landRelief = Math.max(1, peakY - baseLandY)
  const effSnowline = input.snowlineY ?? Math.max(sea + sn.minOffset, Math.trunc(baseLandY + sn.reliefShare * landRelief))
  const coniferY = Math.trunc(baseLandY + sn.coniferShare * Math.max(1, effSnowline - baseLandY))
  let climateSnowline: number | null = null
  if (input.temp) {
    let coldMin = Infinity
    for (let i = 0; i < elev.length; i++) {
      if (input.temp[i] <= 0 && elev[i] < coldMin) coldMin = elev[i]
    }
    if (coldMin < Infinity) climateSnowline = Math.max(sea + sn.climateMinOffset, Math.trunc(sea + coldMin / vScale))
  }
  const hM = input.spanKm > 0 ? input.spanKm * 1000 / blocksX : recipe.beach.defaultHM
  const beachBand = Math.max(recipe.beach.minBand, Math.round(recipe.beach.bandMeters / hM))
  return { vScale, maxY, baseLandY, effSnowline, coniferY, climateSnowline, blocksX, blocksZ, hM, beachBand }
}

/** numpy percentile (linear interpolation) on a sorted array. */
function percentileSorted(sorted: number[], pct: number): number {
  if (sorted.length === 0) return 0
  const rank = (pct / 100) * (sorted.length - 1)
  const lo = Math.floor(rank)
  const hi = Math.ceil(rank)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo)
}

export interface HydrologyPatch {
  lakes: Uint8Array
  channels: Uint8Array
  perennial: Uint8Array
  lakeLevelM: Float32Array
  accumulation: Float32Array
  kmPerPx: number
}

export interface ChunkFieldsInput {
  /** Halo patch rasters, side = 16 + 2*halo, row-major [z,x]. */
  elevPatch: ArrayLike<number>
  tempPatch?: ArrayLike<number> | null
  precipPatch?: ArrayLike<number> | null
  hydrologyPatch?: HydrologyPatch | null
  scalars: WindowScalars
  cx: number
  cz: number
  seed: number
  halo: number
  riverOnset: number
  trees?: boolean
}

export interface ChunkFields {
  surfY: Int16Array
  surfBlock: Uint8Array
  waterTop: Int16Array
  biome4: Uint8Array
  /** 1-ring border surfY/waterTop for side-face culling (4*16 + 4 corners). */
  border: Int16Array
  borderWater: Int16Array
  /** Vegetation overlay blocks clipped to the chunk: [lx, y, lz, blk] (global y). */
  overlays: Array<[number, number, number, number]>
}

const side = recipe.format.chunkSide

/**
 * Compute the 16×16 chunk fields from a halo patch. The patch side is 16+2*halo;
 * the chunk interior is rows/cols [halo, halo+16). Slope/beach use halo neighbors
 * so interior cells match the whole-window computation.
 */
export function chunkFields(input: ChunkFieldsInput): ChunkFields {
  const { elevPatch, tempPatch, precipPatch, hydrologyPatch, scalars, cx, cz, seed, halo, riverOnset } = input
  const sea = recipe.seaLevelY
  const cls = recipe.classification
  const ps = side + 2 * halo
  const ox = cx * side - halo
  const oz = cz * side - halo
  const idx = (z: number, x: number): number => z * ps + x

  // surf_y over the patch
  const surfY = new Int16Array(ps * ps)
  for (let i = 0; i < ps * ps; i++) {
    let sy = rintHalfEven(sea + elevPatch[i] / scalars.vScale)
    sy = Math.min(Math.max(sy, recipe.minY + 6), scalars.maxY - 12)
    if (elevPatch[i] < 0) sy = Math.min(sy, sea - 1)
    surfY[i] = sy
  }
  // slope via central differences, one-sided edges (np.gradient edge_order=1)
  const slope = new Float32Array(ps * ps)
  for (let z = 0; z < ps; z++) {
    for (let x = 0; x < ps; x++) {
      const gx = x === 0 ? surfY[idx(z, 1)] - surfY[idx(z, 0)]
        : x === ps - 1 ? surfY[idx(z, ps - 1)] - surfY[idx(z, ps - 2)]
        : (surfY[idx(z, x + 1)] - surfY[idx(z, x - 1)]) / 2
      const gy = z === 0 ? surfY[idx(1, x)] - surfY[idx(0, x)]
        : z === ps - 1 ? surfY[idx(ps - 1, x)] - surfY[idx(ps - 2, x)]
        : (surfY[idx(z + 1, x)] - surfY[idx(z - 1, x)]) / 2
      slope[idx(z, x)] = Math.hypot(gx, gy)
    }
  }
  // noise fields in global coordinates
  const bandNoise = fbmValueNoise2D(ps, ps, seed + recipe.noise.seedOffsets.band, ox, oz)
  const splat = fbmValueNoise2D(ps, ps, seed + recipe.noise.seedOffsets.splat, ox, oz)
  const forest = fbmValueNoise2D(ps, ps, seed + recipe.noise.seedOffsets.forest, ox, oz)
  const feathered = new Float32Array(ps * ps)
  for (let i = 0; i < ps * ps; i++) feathered[i] = surfY[i] + bandNoise[i] * recipe.noise.feather

  // surface block classification
  const surfBlock = new Uint8Array(ps * ps).fill(BLK.GRASS)
  for (let i = 0; i < ps * ps; i++) {
    if (surfBlock[i] === BLK.GRASS && splat[i] > cls.mossSplat) surfBlock[i] = BLK.MOSS
    if (surfBlock[i] === BLK.GRASS && splat[i] < cls.coarseSplat && slope[i] > cls.coarseSlope) surfBlock[i] = BLK.COARSE_DIRT
  }
  for (let i = 0; i < ps * ps; i++) if (feathered[i] >= scalars.coniferY) surfBlock[i] = BLK.PODZOL
  for (let i = 0; i < ps * ps; i++) {
    if (slope[i] > cls.steepSlope) {
      surfBlock[i] = BLK.STONE
      if (splat[i] > cls.andesiteSplat) surfBlock[i] = BLK.ANDESITE
      else if (splat[i] < cls.cobbleSplat) surfBlock[i] = BLK.COBBLESTONE
    }
  }
  for (let i = 0; i < ps * ps; i++) if (feathered[i] >= scalars.effSnowline) surfBlock[i] = BLK.SNOW

  // hydrology water_top + carve
  const waterTop = new Int16Array(ps * ps).fill(sea)
  if (hydrologyPatch) {
    const h = hydrologyPatch
    const hyd = recipe.hydrology
    for (let i = 0; i < ps * ps; i++) {
      if (h.lakes[i]) {
        const ly = rintHalfEven(sea + h.lakeLevelM[i] / scalars.vScale)
        waterTop[i] = Math.max(waterTop[i], ly)
      }
    }
    for (let i = 0; i < ps * ps; i++) {
      const ratio = Math.min(Math.max(h.accumulation[i] / riverOnset, hyd.ratioClip[0]), hyd.ratioClip[1])
      const carve = rintHalfEven(Math.min(Math.max(1 + hyd.carveLog2Coef * Math.log2(ratio), hyd.carveMin), hyd.carveMax))
      const wetSeasonal = h.channels[i] && !h.perennial[i] && (precipPatch ? precipPatch[i] >= hyd.seasonalPrecipMin : false)
      const carrying = h.perennial[i] || wetSeasonal
      if (carrying) {
        surfY[i] = Math.max(surfY[i] - carve, recipe.minY + 6)
        waterTop[i] = surfY[i] + 1
      }
      if (h.channels[i]) surfBlock[i] = BLK.GRAVEL
      if (carrying) surfBlock[i] = BLK.GRAVEL
    }
  }

  // beach band: nearest-water distance within halo (exact for interior cells <= band)
  const waterPresent = new Uint8Array(ps * ps)
  for (let i = 0; i < ps * ps; i++) waterPresent[i] = waterTop[i] > surfY[i] ? 1 : 0
  const band = scalars.beachBand
  const nearWater = new Uint8Array(ps * ps)
  for (let z = 0; z < ps; z++) {
    for (let x = 0; x < ps; x++) {
      const i = idx(z, x)
      if (waterPresent[i]) { nearWater[i] = 1; continue }
      let minD2 = Infinity
      for (let wz = Math.max(0, z - band); wz <= Math.min(ps - 1, z + band); wz++) {
        for (let wx = Math.max(0, x - band); wx <= Math.min(ps - 1, x + band); wx++) {
          if (waterPresent[idx(wz, wx)]) {
            const d2 = (wz - z) ** 2 + (wx - x) ** 2
            if (d2 < minD2) minD2 = d2
          }
        }
      }
      nearWater[i] = minD2 <= band * band ? 1 : 0
    }
  }
  for (let i = 0; i < ps * ps; i++) {
    if (surfY[i] <= sea + cls.beachSandY && nearWater[i]) surfBlock[i] = BLK.SAND
    if (surfY[i] <= sea + cls.beachGravelY && slope[i] > cls.beachGravelSlope && nearWater[i]) surfBlock[i] = BLK.GRAVEL
  }

  // 4×4 biome map (subsample [2::4] of the chunk interior) + climate override
  const biome4 = new Uint8Array(16)
  const t4: number[] = []
  const p4: number[] = []
  const e4: number[] = []
  const sl4: number[] = []
  const base4: number[] = []
  for (let bz = 0; bz < 4; bz++) {
    for (let bx = 0; bx < 4; bx++) {
      const pz = halo + 2 + bz * 4
      const px = halo + 2 + bx * 4
      const i = idx(pz, px)
      const sy4 = surfY[i]
      const fy4 = feathered[i]
      let b: number = BIOME.PLAINS
      if (forest[i] > cls.forestNoise) b = BIOME.FOREST
      if (fy4 >= scalars.coniferY) b = BIOME.TAIGA
      if (slope[i] > cls.steepSlope) b = BIOME.STONY_PEAKS
      if (fy4 >= scalars.effSnowline) b = BIOME.SNOWY_SLOPES
      if (sy4 <= sea + cls.beachSandY && nearWater[i]) b = BIOME.BEACH
      if (sy4 < sea) b = BIOME.OCEAN
      if (sy4 < sea - cls.deepOceanOffset) b = BIOME.DEEP_OCEAN
      base4.push(b)
      sl4.push(slope[i])
      e4.push(elevPatch[i])
      t4.push(tempPatch ? tempPatch[i] : 0)
      p4.push(precipPatch ? precipPatch[i] : 0)
    }
  }
  const climateDriven = !!tempPatch && !!precipPatch
  const finalBiome4 = climateDriven ? climateBiomeIds(t4, p4, e4, sl4, base4) : Uint8Array.from(base4)
  for (let i = 0; i < 16; i++) biome4[i] = finalBiome4[i]

  // climate surface classes + climate snowline on the patch interior
  if (climateDriven) {
    if (scalars.climateSnowline !== null) {
      for (let i = 0; i < ps * ps; i++) if (feathered[i] >= scalars.climateSnowline) surfBlock[i] = BLK.SNOW
    }
    for (let z = 0; z < ps; z++) {
      for (let x = 0; x < ps; x++) {
        const i = idx(z, x)
        const bz = Math.min(3, Math.max(0, Math.floor((z - halo - 2) / 4)))
        const bx = Math.min(3, Math.max(0, Math.floor((x - halo - 2) / 4)))
        const b = finalBiome4[bz * 4 + bx]
        const land = elevPatch[i] > 0 && b !== BIOME.STONY_PEAKS && b !== BIOME.SNOWY_SLOPES
        if (!land) continue
        if (b === BIOME.DESERT) surfBlock[i] = BLK.SAND
        else if (b === BIOME.BADLANDS) surfBlock[i] = BLK.RED_SAND
        else if (b === BIOME.SAVANNA && splat[i] < cls.savannaSplat) surfBlock[i] = BLK.COARSE_DIRT
        else if (b === BIOME.JUNGLE) surfBlock[i] = BLK.MOSS
      }
    }
  }

  // extract interior 16×16 + 1-ring border
  const outSurf = new Int16Array(side * side)
  const outBlock = new Uint8Array(side * side)
  const outWater = new Int16Array(side * side)
  for (let z = 0; z < side; z++) {
    for (let x = 0; x < side; x++) {
      const i = idx(halo + z, halo + x)
      outSurf[z * side + x] = surfY[i]
      outBlock[z * side + x] = surfBlock[i]
      outWater[z * side + x] = waterTop[i]
    }
  }
  const border = new Int16Array(68)
  const borderWater = new Int16Array(68)
  // edges: top row z=halo-1, bottom z=halo+16, left x=halo-1, right x=halo+16 (16 each) + 4 corners
  let bi = 0
  for (let x = 0; x < side; x++) { border[bi] = surfY[idx(halo - 1, halo + x)]; borderWater[bi++] = waterTop[idx(halo - 1, halo + x)] }
  for (let x = 0; x < side; x++) { border[bi] = surfY[idx(halo + side, halo + x)]; borderWater[bi++] = waterTop[idx(halo + side, halo + x)] }
  for (let z = 0; z < side; z++) { border[bi] = surfY[idx(halo + z, halo - 1)]; borderWater[bi++] = waterTop[idx(halo + z, halo - 1)] }
  for (let z = 0; z < side; z++) { border[bi] = surfY[idx(halo + z, halo + side)]; borderWater[bi++] = waterTop[idx(halo + z, halo + side)] }
  const corners = [[halo - 1, halo - 1], [halo - 1, halo + side], [halo + side, halo - 1], [halo + side, halo + side]]
  for (const [z, x] of corners) { border[bi] = surfY[idx(z, x)]; borderWater[bi++] = waterTop[idx(z, x)] }

  const overlays = input.trees
    ? vegetationOverlays({
      surfY, surfBlock: surfBlock.map((block, i) => waterPresent[i] ? BLK.WATER : block),
      slope, forest, biome4, precipPatch, maxY: scalars.maxY,
      cx, cz, seed, halo, ps,
    })
    : []

  return { surfY: outSurf, surfBlock: outBlock, waterTop: outWater, biome4, border, borderWater, overlays }
}