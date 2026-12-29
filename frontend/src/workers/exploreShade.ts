import { composeSurface, type SurfaceComposerInput } from '../viewers/map/surfaceComposer'
import { fbm2, forestPatchKm, valueNoise } from './exploreNoise'

export const AO_N = 33

export interface ShadeInput extends Omit<SurfaceComposerInput, 'baseM'> {
  slope: Float32Array
  snow: Float32Array
  density: Float64Array
  footprint: number
  lonCol: Float64Array
  lonKmScale: Float64Array
  latKm: Float64Array
  aoGrid: Float32Array | null
  aoU: Float64Array | null
  aoV: Float64Array
}

export interface ShadedTile {
  rgba: Uint8Array
  shadeMs: number
}

export function shadeTile(input: ShadeInput): ShadedTile {
  const started = performance.now()
  const { width: w, height: h, slope, density, snow, seaLevelM, footprint, aoGrid, aoU, aoV } = input
  const n = w * h
  // The explorer uses the sampled terrain for both the coastline and relief.
  // A registered coast can enclose dry depressions below the sea datum.
  const rgba = composeSurface({ ...input, baseM: input.finalM }, true)
  const crownFade = Math.min(1, 0.016 / Math.max(1e-6, footprint * 4))
  const crownCoarseFade = Math.min(1, 0.055 / Math.max(1e-6, footprint * 4))
  const debrisFade = Math.min(1, 0.42 / Math.max(1e-6, footprint * 4))
  // Fixed world-space grain wavelength keeps adjacent tiles continuous; the
  // amplitude fades on coarse tiles (footprint approaching the wavelength) so
  // sub-pixel noise does not alias, instead of scaling wavelength per tile.
  const grainWaveKm = 0.8
  const grainFade = Math.min(1, grainWaveKm / (footprint * 4))
  const smooth = (u: number): number => { const v = Math.max(0, Math.min(1, u)); return v * v * (3 - 2 * v) }
  const ROCK_R = 0.45, ROCK_G = 0.42, ROCK_B = 0.38
  const SAND_R = 0.78, SAND_G = 0.72, SAND_B = 0.55
  const SOIL_R = 0.36, SOIL_G = 0.30, SOIL_B = 0.23
  const STONE_R = 0.40, STONE_G = 0.38, STONE_B = 0.35
  for (let k = 0; k < n; k++) {
    const o = k * 4
    let r = rgba[o] / 255
    let g = rgba[o + 1] / 255
    let b = rgba[o + 2] / 255
    const i = k % w
    const j = (k / w) | 0
    const x = input.lonCol[i] * input.lonKmScale[j]
    const y = input.latKm[j]
    // Preserve the rounding of the per-pixel Float32 material channels.
    const grainV = grainFade > 0.01 ? Math.fround(fbm2(x / grainWaveKm, y / grainWaveKm)) * grainFade : 0
    if (input.landMask[k]) {
      const base = density[k]
      const cover = base > 0.005 ? Math.max(0, Math.min(1, base * forestPatchKm(x, y))) : 0
      const canopy = Math.fround(cover)
      // Grain: subtle albedo mottling so large flat fields are not pure colour.
      const mott = 1 + grainV * 0.06
      r *= mott; g *= mott; b *= mott
      // Rock on steep slopes, with grain variation in its tone.
      const sl = slope[k]
      const rockMix = 0.75 * smooth((sl - 0.42) / 0.40)
      if (rockMix > 0.001) {
        const tone = 1 + grainV * 0.12
        r = r * (1 - rockMix) + Math.max(0, Math.min(1, ROCK_R * tone)) * rockMix
        g = g * (1 - rockMix) + Math.max(0, Math.min(1, ROCK_G * tone)) * rockMix
        b = b * (1 - rockMix) + Math.max(0, Math.min(1, ROCK_B * tone)) * rockMix
      }
      // Coastal band: sandy low shore and a wet darker line at the waterline.
      // Dry basins may lie below the datum. Fade on either side of it so
      // sand and wetness weights never extrapolate past the waterline.
      const shoreDistance = Math.abs(input.finalM[k] - seaLevelM)
      let sandMix = 0
      if (shoreDistance < 8 && sl < 0.45) {
        sandMix = 0.5 * (1 - shoreDistance / 8) * (1 - rockMix)
        r = r * (1 - sandMix) + SAND_R * (1 + grainV * 0.05) * sandMix
        g = g * (1 - sandMix) + SAND_G * (1 + grainV * 0.05) * sandMix
        b = b * (1 - sandMix) + SAND_B * (1 + grainV * 0.05) * sandMix
      }
      // Soil and debris layer: bare-soil patches on gentle low-canopy ground
      // plus talus/scree on moderate slopes below the rock threshold. Driven by
      // a 0.42 km world-space patch noise so it joins across tiles and fades on
      // coarse tiles where the wavelength is sub-pixel.
      {
        const debrisN = debrisFade > 0.01
          ? Math.fround(fbm2(x / 0.42 + 7.3, y / 0.42 - 11.7) * debrisFade) : 0
        const patch = 0.55 + 0.45 * smooth((debrisN + 0.35) / 0.7)
        const talus = smooth((sl - 0.16) / 0.34)
        const soilMix = Math.max(0, Math.min(0.45,
          (0.10 * patch + 0.32 * talus * patch)
          * (1 - rockMix * 0.9) * (1 - sandMix * 0.8) * (1 - canopy * 0.75)))
        if (soilMix > 0.003) {
          const stone = smooth((sl - 0.28) / 0.30)
          const tone = 1 + grainV * 0.12 + debrisN * 0.08
          const sr = Math.min(1, (SOIL_R * (1 - stone) + STONE_R * stone) * tone)
          const sg = Math.min(1, (SOIL_G * (1 - stone) + STONE_G * stone) * tone)
          const sb = Math.min(1, (SOIL_B * (1 - stone) + STONE_B * stone) * tone)
          r = r * (1 - soilMix) + sr * soilMix
          g = g * (1 - soilMix) + sg * soilMix
          b = b * (1 - soilMix) + sb * soilMix
        }
      }
      // Wet shore: a darker, slightly cooler band up to ~2.2 m from the
      // waterline with grain breakup so the coast is not a uniform stripe.
      if (shoreDistance < 2.2) {
        const wetT = 1 - shoreDistance / 2.2
        const wet = 1 - 0.22 * wetT * (0.85 + 0.15 * grainV)
        r *= wet * (1 - 0.02 * wetT)
        g *= wet * (1 - 0.01 * wetT)
        b *= wet
      }
      // Far forest canopy: the same forest density field that plants trees
      // darkens and greens the ground beneath them, with a crown mottling that
      // fades out as the tile footprint outgrows the 16 m crowns. This carries
      // forest continuity to the horizon where individual trees are sub-pixel.
      if (canopy > 0.01) {
        const mix = canopy * (1 - rockMix * 0.45) * (1 - sandMix * 0.5)
        if (mix > 0.005) {
          const cr = cover > 0.01 && crownFade > 0.01
            ? Math.fround(fbm2(x / 0.016 + 3.1, y / 0.016 - 8.4)) * crownFade : 0
          const cc = cover > 0.01 && crownCoarseFade > 0.01
            ? Math.fround(valueNoise(x / 0.055 + 41.3, y / 0.055 - 27.7)) * crownCoarseFade : 0
          const shade = 1 - 0.24 * mix + (cr * 0.12 + cc * 0.10) * mix
          r *= shade; g *= shade; b *= shade
          const blend = 0.38 * mix
          r = r * (1 - blend) + 0.13 * blend
          g = g * (1 - blend) + 0.24 * blend
          b = b * (1 - blend) + 0.09 * blend
        }
      }
      // Snow cover over rock, sand and far canopy; AO below still shades it.
      const snowMix = snow[k]
      if (snowMix > 0.004) {
        const tone = 1 + grainV * 0.03
        const sr = Math.min(1, 0.92 * tone)
        const sg = Math.min(1, 0.94 * tone)
        const sb = Math.min(1, 0.97 * tone)
        r = r * (1 - snowMix) + sr * snowMix
        g = g * (1 - snowMix) + sg * snowMix
        b = b * (1 - snowMix) + sb * snowMix
      }
      if (aoGrid && aoU) {
        const au = aoU[i], av = aoV[j]
        const u0 = Math.floor(au), v0 = Math.floor(av)
        const u1 = Math.min(AO_N - 1, u0 + 1), v1 = Math.min(AO_N - 1, v0 + 1)
        const tu = au - u0, tv = av - v0
        const a00 = aoGrid[v0 * AO_N + u0], a10 = aoGrid[v0 * AO_N + u1]
        const a01 = aoGrid[v1 * AO_N + u0], a11 = aoGrid[v1 * AO_N + u1]
        const ao = (a00 * (1 - tu) + a10 * tu) * (1 - tv) + (a01 * (1 - tu) + a11 * tu) * tv
        r *= ao; g *= ao; b *= ao
      }
    } else {
      // Water: gentle surface grain plus a pale turquoise shoal and thin foam at the
      // shoreline. Lakes are left to the composer's lake colour.
      const depth = Math.max(seaLevelM - input.finalM[k], 0)
      const wave = 1 + grainV * 0.045
      r *= wave; g *= wave; b *= wave
      if (!input.lake[k]) {
        if (depth < 10) {
          const shoal = 0.35 * (1 - depth / 10)
          r = r * (1 - shoal) + 0.30 * shoal
          g = g * (1 - shoal) + 0.62 * shoal
          b = b * (1 - shoal) + 0.66 * shoal
        }
        if (depth < 1.1) {
          const foam = 0.55 * (1 - depth / 1.1)
          r = r * (1 - foam) + 0.84 * foam
          g = g * (1 - foam) + 0.89 * foam
          b = b * (1 - foam) + 0.91 * foam
        }
      }
    }
    rgba[o] = Math.max(0, Math.min(255, Math.round(r * 255)))
    rgba[o + 1] = Math.max(0, Math.min(255, Math.round(g * 255)))
    rgba[o + 2] = Math.max(0, Math.min(255, Math.round(b * 255)))
  }
  return { rgba, shadeMs: performance.now() - started }
}
