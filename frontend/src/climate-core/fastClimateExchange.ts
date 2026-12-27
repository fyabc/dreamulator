import { fastGridForcing, solveOrogenGrid, type FastClimateGridRequest } from './orogenGridExchange.ts'
import { resolveFastClimateRoute, fastClimateRouteVersion, dailyDaylightLimitDays } from './fastClimateRoute.ts'
import { secondsPerClimateDay } from './climateInput.ts'
import { solveFastRotationPrototype } from './fastRotationPrototype.ts'
import { solveOrogenDaylightPrototypeGrid } from './orogenDaylightPrototype.ts'
import { packRotationClimatology } from './rotationClimatology.ts'
import { RotationClimateConvergenceError } from './rotationClimatePrototype.ts'
import type { OrogenClimateStage } from './orogenClimate.ts'

function approximateDailyGrid(request: FastClimateGridRequest, surface: Float64Array, onStage: (stage: OrogenClimateStage) => void) {
  const forcing = fastGridForcing(request)
  // The daily model's wind drag scales with spin, so keep its dynamics in the
  // calibrated short-day range when the supplied rotation is arbitrarily slow.
  forcing.planet = { ...forcing.planet,
    rotationRadPerS: Math.max(forcing.planet?.rotationRadPerS ?? 0, 2 * Math.PI / (dailyDaylightLimitDays * secondsPerClimateDay)) }
  return solveOrogenGrid(forcing, surface, onStage)
}

/** Shared Node and browser binary exchange for the selected fast model. */
export function solveFastClimateGrid(request: FastClimateGridRequest, surface: Float64Array,
  onStage: (stage: OrogenClimateStage) => void) {
  const route = resolveFastClimateRoute(request.climateInput)
  if ('reason' in route) throw new RangeError(route.reason)
  const routeMetadata = { route: route.mode, routeVersion: fastClimateRouteVersion, warning: route.warning }
  if (route.mode === 'daily-mean' || route.mode === 'daily-with-daylight') {
    const daily = route.mode === 'daily-with-daylight' ? solveOrogenDaylightPrototypeGrid(request, surface, onStage)
      : route.warning ? approximateDailyGrid(request, surface, onStage)
      : solveOrogenGrid(fastGridForcing(request), surface, onStage)
    const incomplete = daily.metadata.rainConvergence.some(pass =>
      pass.some(month => month.status === 'stalled' || month.status === 'limit'))
    const warning = route.warning ?? (incomplete ? 'climate_fast_water_approximation' : undefined)
    return { packed: daily.packed, metadata: { ...daily.metadata, ...routeMetadata, warning } }
  }
  const start = performance.now()
  onStage('initialTemperature')
  try {
    const result = solveFastRotationPrototype({
      ...request,
      substellarLongitudeAtEpochDeg: route.warning === 'climate_fast_epoch_approximation' ? 0
        : request.climateInput.substellarLongitudeAtEpochDeg ?? undefined,
      useSynchronousDaylightTransport: route.mode === 'fixed-star',
      allowUnclosedMovingCycle: route.mode === 'moving-star',
    }, surface)
    if (result.budget.periodicConverged) {
      onStage('circulation')
      const { packed, rainMonthSeconds, orogenEquinoxMonth } = packRotationClimatology(request, surface, result)
      return { packed, metadata: { ...routeMetadata, rainMonthSeconds, orogenEquinoxMonth,
        seconds: (performance.now() - start) / 1000, budget: result.budget } }
    }
  } catch (error) {
    if (!(error instanceof RotationClimateConvergenceError)) throw error
  }
  const daily = approximateDailyGrid(request, surface, onStage)
  return { packed: daily.packed, metadata: { ...daily.metadata, ...routeMetadata, route: 'daily-mean',
    warning: 'climate_fast_convergence_approximation', seconds: (performance.now() - start) / 1000 } }
}
