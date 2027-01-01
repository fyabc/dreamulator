// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { earthOrogenPlanet } from './orogenPlanet.ts'

/** Integrate the Planck fraction on the bright side of the project's 1.1 µm ice band split. */
function brightIceBandFraction(stellarTemperatureK: number): number {
  const limit = Math.min(50, 0.01438777 / (1.1e-6 * stellarTemperatureK))
  const intervals = 255
  const step = limit / intervals
  const integrand = (x: number) => x ** 3 / Math.expm1(x)
  let sum = integrand(limit) / 2
  for (let i = 1; i < intervals; i++) sum += integrand(i * step)
  return Math.max(0, 1 - 15 / Math.PI ** 4 * step * sum)
}

const solarBrightIceBand = brightIceBandFraction(earthOrogenPlanet.stellarTemperatureK)

/** Reweight the reference snow and ice albedos with the shared two-band ice optics. */
export function iceAlbedosUnderStellarSpectrum(stellarTemperatureK: number) {
  const seasonalSnow = 0.325
  const denseIce = 0.60
  if (stellarTemperatureK === earthOrogenPlanet.stellarTemperatureK) return { seasonalSnow, denseIce }

  const brightBand = brightIceBandFraction(stellarTemperatureK)
  const infraredAlbedo = 0.2
  const weight = (solarAlbedo: number) => {
    const contrast = solarAlbedo - infraredAlbedo
    return solarAlbedo * (infraredAlbedo + brightBand * contrast) / (infraredAlbedo + solarBrightIceBand * contrast)
  }
  return { seasonalSnow: weight(seasonalSnow), denseIce: weight(denseIce) }
}

/** Permute the lattice with the Park–Miller generator and the reference seed convention. */
function albedoPermutation(worldSeed: number) {
  const seed = (worldSeed * 0x2c1b + 0x51) >>> 0
  const modulus = 2_147_483_647
  let state = (Math.abs(Math.floor(seed * 9301 + 49297)) % (modulus - 1)) + 1
  const values = Uint8Array.from({ length: 256 }, (_, index) => index)
  for (let index = 255; index > 0; index--) {
    state = (state * 16_807) % modulus
    const swap = Math.floor((state - 1) * (index + 1) / (modulus - 1))
    const old = values[index]
    values[index] = values[swap]
    values[swap] = old
  }
  return values
}

/** Evaluate the compact contribution of one standard 3D simplex gradient. */
function corner(x: number, y: number, z: number, hash: number): number {
  const radius = 0.6 - x * x - y * y - z * z
  if (radius <= 0) return 0
  const gradient = hash % 12
  const first = gradient < 8 ? x : y
  const second = gradient < 4 ? y : z
  return radius ** 4 * ((gradient & 1 ? -first : first) + (gradient & 2 ? -second : second))
}

/** Walk the simplex corners in the order implied by the ranks of the three coordinates. */
function simplex3D(x: number, y: number, z: number, permutation: Uint8Array): number {
  const skew = (x + y + z) / 3
  const i = Math.floor(x + skew)
  const j = Math.floor(y + skew)
  const k = Math.floor(z + skew)
  const unskew = (i + j + k) / 6
  const a = x - i + unskew
  const b = y - j + unskew
  const c = z - k + unskew
  const rankA = Number(a >= b) + Number(a >= c)
  const rankB = Number(b > a) + Number(b >= c)
  const rankC = 3 - rankA - rankB
  let sum = 0
  for (let step = 0; step < 4; step++) {
    const di = Number(rankA >= 3 - step)
    const dj = Number(rankB >= 3 - step)
    const dk = Number(rankC >= 3 - step)
    const hash = permutation[(i + di + permutation[(j + dj + permutation[(k + dk) & 255]) & 255]) & 255]
    const correction = step / 6
    sum += corner(a - di + correction, b - dj + correction, c - dk + correction, hash)
  }
  return 32 * sum
}

/** Sample four octaves of reflectivity variation on the unit sphere, including across the map seam. */
export function temperatureAlbedoAnomaly(
  rows: number, columns: number, worldSeed: number, radiusM = earthOrogenPlanet.radiusM,
): Float64Array {
  const permutation = albedoPermutation(worldSeed)
  const output = new Float64Array(rows * columns)
  const scale = radiusM / 1000 / 900
  const x = Float64Array.from({ length: columns }, (_, column) =>
    Math.cos(-Math.PI + 2 * Math.PI * (column + 0.5) / columns))
  const y = Float64Array.from({ length: columns }, (_, column) =>
    Math.sin(-Math.PI + 2 * Math.PI * (column + 0.5) / columns))
  for (let row = 0; row < rows; row++) {
    const latitude = Math.PI / 2 - Math.PI * (row + 0.5) / rows
    const xy = scale * Math.cos(latitude)
    const z = scale * Math.sin(latitude)
    for (let column = 0; column < columns; column++) {
      let value = 0
      for (const frequency of [1, 2, 4, 8]) {
        value += simplex3D(x[column] * xy * frequency, y[column] * xy * frequency, z * frequency, permutation) / frequency
      }
      output[row * columns + column] = 0.025 * Math.max(-1, Math.min(1, 2 * value / 1.875))
    }
  }
  return output
}
