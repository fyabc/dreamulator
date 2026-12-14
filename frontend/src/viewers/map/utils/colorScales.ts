/**
 * Color scales for map layer rendering.
 *
 * Each scale maps a normalised value [0, 1] to an RGB triplet.
 * Designed for use in GLSL shaders as lookup textures (1-D data textures).
 *
 * The colour DATA is a single source in `palettes.json` (also read by the
 * Python backend for headless PNG export — see `src/dreamulator/map/`).
 * This module re-exports that data with the typed views the map renderer
 * expects, and keeps the LUT-generation helpers that consume it.
 */
import palettesJson from '@dreamulator/palettes'

export interface ColorStop {
  value: number // 0..1
  color: [number, number, number] // RGB 0..255
}

// ---------------------------------------------------------------------------
// Categorical palettes (hex strings)
// ---------------------------------------------------------------------------

/** Standard Köppen-Geiger color palette (Beck et al. 2018), incl. `Ocean`. */
export const KOPPEN_COLORS: Record<string, string> = palettesJson.categorical.koppen

/** UCC classification palette (profile v0): 12 land classes keyed
 *  `"<thermal>/<supply>"` + 4 ocean thermal bands keyed by the bare thermal
 *  name.  The supply grade picks the hue family (arid warm red-orange →
 *  transitional olive-gold → humid green; the Köppen reading habit where dry
 *  is warm-coloured), the thermal band shifts value/temperature within the
 *  family (colder = greyer). */
export const UCC_COLORS: Record<string, string> = palettesJson.categorical.ucc

/** Use a neutral land tint or the marine palette when there is no supply grade. */
export function uccClassColor(thermal: string, supply: string | null, isOcean: boolean): string | undefined {
  const key = supply ? `${thermal}/${supply}` : isOcean ? thermal : `${thermal}/na`
  return UCC_COLORS[key]
}

/** Whittaker biome colors (categorical, 12 land + ocean). */
export const WHITTAKER_COLORS: Record<string, string> = palettesJson.categorical.whittaker

/** USDA soil order colors (categorical, 12 orders). */
export const SOIL_COLORS: Record<string, string> = palettesJson.categorical.soil

/** Distinct categorical palette for tectonic plates. */
export const PLATE_COLORS: string[] = palettesJson.categorical.plate

/** Get a hex colour for a plate index. */
export function plateColor(index: number): string {
  return PLATE_COLORS[index % PLATE_COLORS.length]
}

// ---------------------------------------------------------------------------
// Continuous scales (ColorStop[] — RGB triplets)
// ---------------------------------------------------------------------------

/** Mixed hypsometric tint (static fallback). Ocean NOAA ETOPO1 + land ESRI. */
export const TERRAIN_SCALE: ColorStop[] = palettesJson.continuous.terrain as ColorStop[]

/** Binary land/sea. */
export const LANDSEA_SCALE: ColorStop[] = palettesJson.continuous.landsea as ColorStop[]

/** NPP sequential heatmap: warm-beige (low) → deep green (high). */
export const NPP_SCALE: ColorStop[] = palettesJson.continuous.npp as ColorStop[]

/** Annual mean temperature diverging scale (ColorBrewer RdBu, −40…+40 °C). */
export const TEMPERATURE_SCALE: ColorStop[] = palettesJson.continuous.temperature as ColorStop[]

/** Annual precipitation sequential scale (ColorBrewer YlGnBu, log-normalised). */
export const PRECIP_SCALE: ColorStop[] = palettesJson.continuous.precip as ColorStop[]
export const TEMPERATURE_LIMIT_C = 40

export function sequentialColor(value: number, scale: ColorStop[]): [number, number, number] {
  const clamped = Math.max(0, Math.min(1, value))
  for (let index = scale.length - 1; index >= 0; index--) {
    const start = scale[index]
    if (!(clamped >= start.value)) continue
    const end = scale[index + 1]
    if (!end) return start.color
    const fraction = (clamped - start.value) / (end.value - start.value)
    const channel = (index: 0 | 1 | 2) =>
      Math.round(start.color[index] + (end.color[index] - start.color[index]) * fraction)
    return [channel(0), channel(1), channel(2)]
  }
  return scale[0].color
}

export function temperatureColor(value: number) {
  return sequentialColor((value / TEMPERATURE_LIMIT_C + 1) / 2, TEMPERATURE_SCALE)
}

export function scaleGradient(scale: ColorStop[]) {
  return `linear-gradient(to right, ${scale.map(({ color, value }) =>
    `rgb(${color.join(',')}) ${value * 100}%`).join(', ')})`
}
export const PRECIP_TOTAL_LIMIT_MM = 30_000
export const PRECIP_WINDOW_LIMIT_MM = 2_500

/** Habitability grade (宜居等级): dark slate → amber → green → teal. */
export const HABITABILITY_SCALE: ColorStop[] = palettesJson.continuous.habitability as ColorStop[]

/** Agriculture grade (农业等级): dark grey → beige → yellow → gold. */
export const AGRICULTURE_SCALE: ColorStop[] = palettesJson.continuous.agriculture as ColorStop[]


// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

/** Parse a hex color string to an [r, g, b] tuple (0–255). */
function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '')
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ]
}

// ---------------------------------------------------------------------------
// Adaptive hypsometric tint
// ---------------------------------------------------------------------------

/**
 * Generate an adaptive RGBA lookup table based on the actual elevation range.
 *
 * The LUT is normalized so that index 0 = minElev and index N-1 = maxElev.
 * Colour breaks come from `palettes.json` (single source with the backend).
 * `paletteKey` selects the scheme — `"adaptive_terrain"` (default): the NOAA
 * ETOPO1 ocean + ESRI Natural Earth land scheme researched in
 * docs/usage/map-workflow.md § 配色方案, for water worlds; or
 * `"adaptive_terrain_land"`: a waterless hypsometric ramp (no ocean blues —
 * below-datum elevations are dark basins, not sea floor) for bodies without
 * surface liquid water (Mars / Moon / Venus / Titan).
 */
export function generateAdaptiveTerrainScale(
  minElev: number,
  maxElev: number,
  seaLevel: number,
  paletteKey: 'adaptive_terrain' | 'adaptive_terrain_land' = 'adaptive_terrain',
): Uint8Array {
  const range = maxElev - minElev || 1
  const palette = palettesJson[paletteKey]
  const lutSize: number = palette.lut_size
  const lut = new Uint8Array(lutSize * 4)

  // Resolve declarative breaks (anchor/fraction/clamp_m/sign) → elevation stops.
  const colorBreaks = palette.breaks.map((b) => {
    const anchorElev = b.anchor === 'min' ? minElev : b.anchor === 'sea' ? seaLevel : maxElev
    // fixed_m: absolute offset in metres (charted depths are physical);
    // clamp caps fraction-derived offsets (planet-wide ranges would stretch
    // them beyond their charted depths). Mirrors palettes.py exactly.
    const offset =
      'fixed_m' in b && b.fixed_m != null
        ? (b.fixed_m as number)
        : b.clamp_m != null
          ? Math.min(range * (b.fraction ?? 0), b.clamp_m)
          : range * (b.fraction ?? 0)
    const elev = anchorElev + b.sign * offset
    return { elev, color: hexToRgb(b.color) }
  })
  colorBreaks.sort((a, b) => a.elev - b.elev)

  // Pin sea level to a bin boundary: a uniform 256-bin LUT over a ~13 km range
  // is ~51 m/bin, so rounding alone paints -0.4 m with the land colour of the
  // bin straddling zero. Piecewise spacing keeps each side's colours exact.
  const bins = lutSize - 1
  const seaBin =
    seaLevel > minElev && seaLevel < maxElev
      ? Math.round((bins * (seaLevel - minElev)) / range)
      : -1
  for (let i = 0; i < lutSize; i++) {
    // Map LUT index to elevation in metres (sea pinned at bin seaBin)
    const elev =
      seaBin > 0 && seaBin < bins
        ? i < seaBin
          ? minElev + (i / seaBin) * (seaLevel - minElev)
          : seaLevel + ((i - seaBin) / (bins - seaBin)) * (maxElev - seaLevel)
        : minElev + (i / bins) * range

    // Find surrounding color stops
    let lower = colorBreaks[0]
    let upper = colorBreaks[colorBreaks.length - 1]
    for (let s = 0; s < colorBreaks.length - 1; s++) {
      if (elev >= colorBreaks[s].elev && elev <= colorBreaks[s + 1].elev) {
        lower = colorBreaks[s]
        upper = colorBreaks[s + 1]
        break
      }
    }

    const segRange = upper.elev - lower.elev
    const t = segRange > 0 ? (elev - lower.elev) / segRange : 0

    lut[i * 4 + 0] = Math.round(lower.color[0] + t * (upper.color[0] - lower.color[0]))
    lut[i * 4 + 1] = Math.round(lower.color[1] + t * (upper.color[1] - lower.color[1]))
    lut[i * 4 + 2] = Math.round(lower.color[2] + t * (upper.color[2] - lower.color[2]))
    lut[i * 4 + 3] = 255
  }

  return lut
}

/**
 * LUT bin index for a height, with sea level pinned to a bin boundary so
 * sub-bin heights keep their own side's colour (mirror of the piecewise LUT
 * spacing in generateAdaptiveTerrainScale; consumers must not round a uniform
 * normalized height, which mispaints near-sea cells by up to half a bin).
 */
export function terrainBinIndex(
  height: number,
  minElev: number,
  maxElev: number,
  seaLevel: number,
  bins: number,
): number {
  const range = maxElev - minElev || 1
  if (seaLevel <= minElev || seaLevel >= maxElev) {
    return Math.max(0, Math.min(bins, Math.round((bins * (height - minElev)) / range)))
  }
  const seaBin = Math.round((bins * (seaLevel - minElev)) / range)
  if (height < seaLevel) {
    const span = seaLevel - minElev || 1
    return Math.max(0, Math.min(seaBin - 1, Math.floor(((height - minElev) / span) * seaBin)))
  }
  const span = maxElev - seaLevel || 1
  return Math.max(
    seaBin,
    Math.min(bins, seaBin + Math.floor(((height - seaLevel) / span) * (bins - seaBin))),
  )
}

// ---------------------------------------------------------------------------
// Utility: generate a 1-D lookup texture from a color scale
// ---------------------------------------------------------------------------

/**
 * Generate a Uint8Array RGB lookup table from a color scale.
 * Suitable for uploading as a 1-D DataTexture to the GPU.
 *
 * @param scale Color stops defining the gradient.
 * @param resolution Number of entries in the lookup table.
 * @returns Uint8Array of length resolution * 3 (RGB).
 */
export function generateLut(
  scale: ColorStop[],
  resolution: number = 1024,
): Uint8Array {
  const lut = new Uint8Array(resolution * 3)
  const stops = [...scale].sort((a, b) => a.value - b.value)

  for (let i = 0; i < resolution; i++) {
    const t = i / (resolution - 1)

    // Find surrounding stops
    let lower = stops[0]
    let upper = stops[stops.length - 1]
    for (let s = 0; s < stops.length - 1; s++) {
      if (t >= stops[s].value && t <= stops[s + 1].value) {
        lower = stops[s]
        upper = stops[s + 1]
        break
      }
    }

    // Interpolate
    const range = upper.value - lower.value
    const alpha = range > 0 ? (t - lower.value) / range : 0
    lut[i * 3 + 0] = Math.round(lower.color[0] + alpha * (upper.color[0] - lower.color[0]))
    lut[i * 3 + 1] = Math.round(lower.color[1] + alpha * (upper.color[1] - lower.color[1]))
    lut[i * 3 + 2] = Math.round(lower.color[2] + alpha * (upper.color[2] - lower.color[2]))
  }

  return lut
}
