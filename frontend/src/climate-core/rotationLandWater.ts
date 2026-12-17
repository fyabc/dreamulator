import { LATENT_HEAT_J_PER_KG, TRIPLE_POINT_K, tetensSaturation, WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K } from '../eps/moistColumn.ts'

// The PlaSim Earth default starts with 0.5 m of water-equivalent capacity.
const capacityKgM2 = 500
const criticalWaterKgM2 = .4 * capacityKgM2
const neutralVaporTransfer = .0013
const referenceWindMs = 7
const dryGas = 287.05
const thawIntervalK = 2

/** Estimate the latent heat demand of saturated, unfrozen land. */
export function rotationLandEvaporationDemand(skinK: number, pressurePa: number, nearSurfaceHumidity: number) {
  if (skinK <= TRIPLE_POINT_K) return { fluxWm2: 0, slopeWm2K: 0 }
  const massConductance = pressurePa / (dryGas * skinK) * neutralVaporTransfer * referenceWindMs
  const saturated = tetensSaturation(skinK, pressurePa, dryGas / WATER_VAPOR_GAS_CONSTANT_J_PER_KG_K)
  const deficit = saturated.specificHumidity - nearSurfaceHumidity
  if (deficit <= 0) return { fluxWm2: 0, slopeWm2K: 0 }
  // A short transition avoids a discontinuous flux at the freezing point of a coarse land cell.
  const thaw = Math.min(1, (skinK - TRIPLE_POINT_K) / thawIntervalK)
  const thawedShare = thaw ** 2 * (3 - 2 * thaw)
  const thawSlope = 6 * thaw * (1 - thaw) / thawIntervalK
  const scale = massConductance * LATENT_HEAT_J_PER_KG
  return { fluxWm2: scale * deficit * thawedShare,
    slopeWm2K: scale * ((saturated.derivativePerK - deficit / skinK) * thawedShare + deficit * thawSlope) }
}

/** At steady state, rain supplies evaporation and the rest drains. */
export function steadyRotationLandWater(demandWm2: number, rainWm2: number) {
  const evaporationWm2 = Math.min(demandWm2, rainWm2)
  const waterKgM2 = rainWm2 > demandWm2 ? capacityKgM2
    : demandWm2 > 0 ? criticalWaterKgM2 * rainWm2 / demandWm2 : 0
  return { evaporationWm2, waterKgM2, runoffWm2: rainWm2 - evaporationWm2 }
}

/** Solve the periodic water store locally with a backward-Euler wetness limit. */
export function solveRotationLandWaterCycle(demandWm2: Float64Array, rainWm2: Float64Array, stepS: number) {
  const count = demandWm2.length
  const massPerWm2 = stepS / LATENT_HEAT_J_PER_KG
  const evaporationWm2 = new Float64Array(count)
  const waterKgM2 = new Float64Array(count)
  const runoffWm2 = new Float64Array(count)

  function advance(initialKgM2: number, save = false) {
    let water = initialKgM2
    for (let j = 0; j < count; j++) {
      const available = water + rainWm2[j] * massPerWm2
      const demand = demandWm2[j] * massPerWm2
      const wetnessLimited = available / (1 + demand / criticalWaterKgM2)
      const uncapped = wetnessLimited <= criticalWaterKgM2 ? wetnessLimited : available - demand
      water = Math.min(uncapped, capacityKgM2)
      if (save) {
        waterKgM2[j] = water
        evaporationWm2[j] = demandWm2[j] * Math.min(1, water / criticalWaterKgM2)
        runoffWm2[j] = Math.max(0, uncapped - capacityKgM2) / massPerWm2
      }
    }
    return water
  }

  let low = 0
  let high = capacityKgM2
  // The phase map is nondecreasing and nonexpansive, so the cycle drift is monotone.
  while (high - low > 1e-7) {
    const middle = (low + high) / 2
    if (advance(middle) > middle) low = middle
    else high = middle
  }
  advance((low + high) / 2, true)
  return { evaporationWm2, waterKgM2, runoffWm2 }
}
