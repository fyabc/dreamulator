/**
 * Typed mirror of `voxelRecipe.json`, the single source of voxelization constants.
 *
 * Python reads `voxelRecipe.json` directly at runtime (no Node). Frontend tests and
 * the Node parity bridge import this mirror because Node's native TypeScript loader
 * needs an import attribute for JSON while Vite uses a plain import. A parity test
 * (`voxelCore.test.ts` and `tests/test_map/test_voxel_core_parity.py`) asserts this
 * object deep-equals the JSON so the two can never drift (principle 2 pinned+parity).
 */

export interface VoxelRecipe {
  schema: string
  palette: string[]
  blockColors: number[][]
  biomes: string[]
  seaLevelY: number
  minY: number
  defaultMaxY: number
  tallMaxY: number
  vScale: { targetSpan: number; tallTargetSpan: number; maxExaggeration: number; min: number; maxElevFloor: number }
  snowline: { minOffset: number; reliefShare: number; landPercentile: number; coniferShare: number; climateMinOffset: number }
  noise: { octaveCells: number[]; amp0: number; ampDecay: number; seedOffsets: { band: number; splat: number; forest: number }; feather: number }
  classification: {
    mossSplat: number; coarseSplat: number; coarseSlope: number; steepSlope: number
    andesiteSplat: number; cobbleSplat: number; beachSandY: number; beachGravelY: number
    beachGravelSlope: number; deepOceanOffset: number; forestNoise: number; savannaSplat: number
  }
  hydrology: { carveLog2Coef: number; carveMin: number; carveMax: number; ratioClip: number[]; seasonalPrecipMin: number }
  beach: { bandMeters: number; minBand: number; defaultHM: number }
  climateBiome: { freezeT: number; taigaT: number; hotT: number; dryP: number; semiP: number; forestP: number; jungleP: number; badlandsSlope: number; seaLevelM: number }
  vegetation: {
    step: number; jitter: number[]; gridMargin: number; placeMargin: number; slopeMax: number
    tyMinOffset: number; tyMaxOffset: number; baseProbPodzol: number; baseProbOther: number
    probNoiseCoef: number; probClip: number[]; precipDiv: number; precipClip: number[]
    birchProb: number; groundCoverPick: number; poppyMax: number; dandelionMax: number
    fernPick: number; groundSlopeMax: number
    trunk: { cactus: number[]; acacia: number[]; jungle: number[]; spruce: number[]; birch: number[]; oak: number[] }
  }
  oreHash: { seedMult: number; gxMult: number; ysMult: number; gzMult: number; mask: number; coalMax: number; ironMin: number; ironMax: number; ironYMax: number; diamondMax: number; diamondYMax: number }
  hashRng: { comment: string; seedMult: number; saltMult: number; xMult: number; zMult: number; iMult: number; mix1: number; mix2: number }
  waterTint: { depthBlocks: number; rgbFactors: number[] }
  light: { azimuthDeg: number; altitudeDeg: number; slopeFactor: number; shadeClip: number[]; dir: number[] }
  column: { subDepth: number; bedrockOffset: number }
  format: { magic: string; version: number; chunkSide: number; lodLevels: number }
  browserVoxel: { maxSide: number }
  rounding: string
}

export const recipe: VoxelRecipe = {
  schema: 'voxel-recipe-v1',
  palette: [
    'minecraft:air', 'minecraft:bedrock', 'minecraft:deepslate', 'minecraft:stone',
    'minecraft:dirt', 'minecraft:grass_block', 'minecraft:sand', 'minecraft:water',
    'minecraft:snow_block', 'minecraft:gravel', 'minecraft:oak_log', 'minecraft:oak_leaves',
    'minecraft:spruce_log', 'minecraft:spruce_leaves', 'minecraft:short_grass', 'minecraft:podzol',
    'minecraft:andesite', 'minecraft:cobblestone', 'minecraft:moss_block', 'minecraft:coarse_dirt',
    'minecraft:birch_log', 'minecraft:birch_leaves', 'minecraft:poppy', 'minecraft:dandelion',
    'minecraft:fern', 'minecraft:coal_ore', 'minecraft:iron_ore', 'minecraft:deepslate_diamond_ore',
    'minecraft:jungle_log', 'minecraft:jungle_leaves', 'minecraft:acacia_log', 'minecraft:acacia_leaves',
    'minecraft:red_sand', 'minecraft:cactus',
  ],
  blockColors: [
    [0, 0, 0], [50, 50, 50], [80, 80, 85], [126, 126, 128], [134, 96, 67],
    [109, 158, 72], [219, 207, 163], [45, 95, 168], [242, 246, 250], [138, 134, 130],
    [102, 76, 46], [62, 118, 46], [74, 56, 36], [44, 82, 54], [102, 152, 66],
    [102, 112, 68], [142, 142, 146], [114, 114, 118], [95, 136, 58], [124, 94, 68],
    [212, 208, 198], [110, 156, 78], [210, 58, 52], [235, 208, 60], [76, 122, 62],
    [92, 92, 96], [140, 124, 112], [70, 170, 175], [86, 62, 38], [58, 122, 46],
    [108, 82, 52], [122, 142, 62], [168, 86, 42], [62, 122, 62],
  ],
  biomes: [
    'minecraft:ocean', 'minecraft:deep_ocean', 'minecraft:beach', 'minecraft:plains',
    'minecraft:forest', 'minecraft:taiga', 'minecraft:stony_peaks', 'minecraft:snowy_slopes',
    'minecraft:desert', 'minecraft:savanna', 'minecraft:jungle', 'minecraft:badlands',
    'minecraft:snowy_plains',
  ],
  seaLevelY: 62,
  minY: -64,
  defaultMaxY: 319,
  tallMaxY: 1967,
  vScale: { targetSpan: 220, tallTargetSpan: 1400, maxExaggeration: 2, min: 1, maxElevFloor: 100 },
  snowline: { minOffset: 120, reliefShare: 0.75, landPercentile: 15, coniferShare: 0.45, climateMinOffset: 40 },
  noise: { octaveCells: [32, 12, 5], amp0: 0.55, ampDecay: 0.5, seedOffsets: { band: 101, splat: 202, forest: 303 }, feather: 10 },
  classification: {
    mossSplat: 0.35, coarseSplat: -0.45, coarseSlope: 0.5, steepSlope: 1.8,
    andesiteSplat: 0.15, cobbleSplat: -0.25, beachSandY: 2, beachGravelY: 3,
    beachGravelSlope: 0.7, deepOceanOffset: 18, forestNoise: -0.15, savannaSplat: -0.2,
  },
  hydrology: { carveLog2Coef: 0.6, carveMin: 1, carveMax: 4, ratioClip: [1, 64], seasonalPrecipMin: 250 },
  beach: { bandMeters: 300, minBand: 2, defaultHM: 90 },
  climateBiome: { freezeT: 0, taigaT: 8, hotT: 18, dryP: 250, semiP: 500, forestP: 800, jungleP: 2000, badlandsSlope: 0.9, seaLevelM: 0 },
  vegetation: {
    step: 7, jitter: [-2, 2], gridMargin: 3, placeMargin: 2, slopeMax: 1.6,
    tyMinOffset: 2, tyMaxOffset: 10, baseProbPodzol: 0.65, baseProbOther: 0.5,
    probNoiseCoef: 0.45, probClip: [0.05, 0.88], precipDiv: 800, precipClip: [0.25, 1.3],
    birchProb: 0.28, groundCoverPick: 0.1, poppyMax: 0.008, dandelionMax: 0.016,
    fernPick: 0.07, groundSlopeMax: 0.9,
    trunk: { cactus: [2, 4], acacia: [4, 6], jungle: [7, 11], spruce: [5, 9], birch: [5, 7], oak: [4, 6] },
  },
  oreHash: { seedMult: 2654435761, gxMult: 73856093, ysMult: 19349663, gzMult: 83492791, mask: 65535, coalMax: 380, ironMin: 380, ironMax: 620, ironYMax: 48, diamondMax: 95, diamondYMax: -16 },
  hashRng: {
    comment: 'hashDraw(seed,salt,x,z,i): h=(seed*2654435761)^(salt*2246822519)^(x*73856093)^(z*83492791)^(i*3266489917) mod 2^32; h=imul(h^(h>>>16),2246822507); h=imul(h^(h>>>13),3266489909); h=(h^(h>>>16))>>>0; return h/2^32. All products mod 2^32 (Math.imul / numpy uint32). fbm lattice value = 2*hashDraw(seed,octaveIndex,gx,gz,0)-1.',
    seedMult: 2654435761, saltMult: 2246822519, xMult: 73856093, zMult: 83492791, iMult: 3266489917, mix1: 2246822507, mix2: 3266489909,
  },
  waterTint: { depthBlocks: 40, rgbFactors: [0.55, 0.45, 0.25] },
  light: { azimuthDeg: 315, altitudeDeg: 45, slopeFactor: 0.6, shadeClip: [0.35, 1.15], dir: [-0.5, -0.5, 0.7071] },
  column: { subDepth: 3, bedrockOffset: 2 },
  format: { magic: 'VXC1', version: 1, chunkSide: 16, lodLevels: 4 },
  browserVoxel: { maxSide: 2048 },
  rounding: 'half-even',
}

/** Palette id constants (index into recipe.palette). */
export const BLK = {
  AIR: 0, BEDROCK: 1, DEEPSLATE: 2, STONE: 3, DIRT: 4, GRASS: 5, SAND: 6, WATER: 7,
  SNOW: 8, GRAVEL: 9, OAK_LOG: 10, OAK_LEAVES: 11, SPRUCE_LOG: 12, SPRUCE_LEAVES: 13,
  SHORT_GRASS: 14, PODZOL: 15, ANDESITE: 16, COBBLESTONE: 17, MOSS: 18, COARSE_DIRT: 19,
  BIRCH_LOG: 20, BIRCH_LEAVES: 21, POPPY: 22, DANDELION: 23, FERN: 24, COAL_ORE: 25,
  IRON_ORE: 26, DIAMOND_ORE: 27, JUNGLE_LOG: 28, JUNGLE_LEAVES: 29, ACACIA_LOG: 30,
  ACACIA_LEAVES: 31, RED_SAND: 32, CACTUS: 33,
} as const

export const BIOME = {
  OCEAN: 0, DEEP_OCEAN: 1, BEACH: 2, PLAINS: 3, FOREST: 4, TAIGA: 5, STONY_PEAKS: 6,
  SNOWY_SLOPES: 7, DESERT: 8, SAVANNA: 9, JUNGLE: 10, BADLANDS: 11, SNOWY_PLAINS: 12,
} as const