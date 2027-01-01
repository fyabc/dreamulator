// Climate reference: World Orogen by raguilar011095 et al. (47edc28, GPL v3).
// Dreamulator TypeScript implementation, Dec 2026. Adaptations: src/dreamulator/notices/SOURCES.txt.
import { advanceSeaIceCoverage, iceFusionHeatJPerM3 } from './seaIcePhysics.ts'

const months = 12
const stepsPerMonth = 2
const freezingResponseWm2K = .002 * iceFusionHeatJPerM3 / 86_400
const meltingResponseWm2K = .003 * iceFusionHeatJPerM3 / 86_400

/** Diagnose seasonal ice from the fast model's smoothed effective ocean temperature. */
export function seasonalIceBudget(landFraction: Float64Array, temperaturesC: readonly Float64Array[], orbitalPeriodS: number) {
  const points = landFraction.length
  if (temperaturesC.length !== months || temperaturesC.some(field => field.length !== points)
    || !(Number.isFinite(orbitalPeriodS) && orbitalPeriodS > 0)) throw new RangeError('Invalid seasonal ice input')
  const coverage = new Float64Array(months * points)
  const dt = orbitalPeriodS / (months * stepsPerMonth)
  const phases = Array.from({ length: months * stepsPerMonth }, (_, index) => {
    const offset = (index + .5) / stepsPerMonth - .5
    const left = (Math.floor(offset) + months) % months
    return { left, right: (left + 1) % months, share: offset - Math.floor(offset) }
  })
  let maximumResidualJm2 = 0
  for (let p = 0; p < points; p++) {
    if (landFraction[p] >= .5 || temperaturesC.every(field => field[p] >= 0)) continue
    let heatJm2 = 0
    let area = 0
    for (let year = 0; year < 5; year++) {
      const start = heatJm2
      let incoming = 0
      let remainder = 0
      for (let step = 0; step < phases.length; step++) {
        const { left, right, share } = phases[step]
        const temperatureC = (1 - share) * temperaturesC[left][p] + share * temperaturesC[right][p]
        const thicknessM = -heatJm2 / iceFusionHeatJPerM3
        const iceThicknessM = area > 0 ? thicknessM / area : thicknessM
        const iceCooling = Math.min(1, .2 / Math.max(iceThicknessM, 1e-3))
        const response = temperatureC < 0
          ? freezingResponseWm2K * (1 - area + area * iceCooling) : meltingResponseWm2K * area
        // Heat beyond complete melt remains in the prescribed fast ocean state.
        const offered = response * temperatureC * dt
        const exchange = Math.min(-heatJm2, offered)
        heatJm2 += exchange
        incoming += offered
        remainder += offered - exchange
        area = advanceSeaIceCoverage(area, thicknessM, -heatJm2 / iceFusionHeatJPerM3)
        if (year === 4) coverage[Math.floor(step / stepsPerMonth) * points + p] += area / stepsPerMonth
      }
      maximumResidualJm2 = Math.max(maximumResidualJm2, Math.abs(heatJm2 - start + remainder - incoming))
    }
  }
  return { coverage, maximumResidualJm2 }
}
