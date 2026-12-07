import type { DryLayerState } from './dryCore'
import type { HorizontalVector } from './spectralTransform'
import { addWindIncrement, multiplyWind, solveProjectedMomentum, type WindTransform } from './spectralWindProjection'

export interface ColumnWindTarget {
  readonly wind: HorizontalVector
  readonly heatJPerM2: Float64Array
}

/** Apply vertical exchange to layer winds and diagnose the kinetic energy transferred to heat. */
export function applyVerticalWindMixing(transform: WindTransform, layers: readonly DryLayerState[], winds: readonly HorizontalVector[],
  layerMassKgPerM2: Float64Array, targets: readonly ColumnWindTarget[]) {
  const { grid, areaMean, windFromVorticityDivergence } = transform
  const columnHeat = new Float64Array(grid.points)
  const projectionHeat = new Float64Array(grid.points)
  const kineticLoss = new Float64Array(grid.points)
  const kineticEnergyScale = new Float64Array(grid.points)
  const momentumEast = new Float64Array(grid.points)
  const momentumNorth = new Float64Array(grid.points)
  const momentumTransferScale = new Float64Array(grid.points)
  const momentumStorageScale = new Float64Array(grid.points)
  let maximumIterations = 0
  let maximumRelativeSolverResidual = 0
  const updated = layers.map((layer, index) => {
    const original = winds[index]
    const target = targets[index]
    const mass = layerMassKgPerM2.subarray(index * grid.points, (index + 1) * grid.points)
    const increment = {
      east: target.wind.east.map((value, point) => value - original.east[point]),
      north: target.wind.north.map((value, point) => value - original.north[point]),
    }
    const { delta, iterations, relativeSolverResidual } = solveProjectedMomentum(transform, multiplyWind(increment, mass), mass)
    maximumIterations = Math.max(maximumIterations, iterations)
    maximumRelativeSolverResidual = Math.max(maximumRelativeSolverResidual, relativeSolverResidual)
    const next = iterations > 0 ? addWindIncrement(layer, delta) : layer
    const wind = next === layer ? original : windFromVorticityDivergence(next.vorticity, next.divergence)
    const heatJPerM2 = target.heatJPerM2.map((heat, point) => {
      const air = mass[point]
      const priorEast = original.east[point]
      const priorNorth = original.north[point]
      const eastChange = wind.east[point] - priorEast
      const northChange = wind.north[point] - priorNorth
      const unresolvedJPerM2 = air * ((increment.east[point] - eastChange) ** 2 + (increment.north[point] - northChange) ** 2) / 2
      momentumEast[point] += air * eastChange
      momentumNorth[point] += air * northChange
      momentumTransferScale[point] += air * (Math.abs(increment.east[point]) + Math.abs(increment.north[point]))
      momentumStorageScale[point] += air * (Math.abs(priorEast) + Math.abs(priorNorth))
      kineticLoss[point] -= air * (eastChange * (priorEast + eastChange / 2) + northChange * (priorNorth + northChange / 2))
      kineticEnergyScale[point] += air * (priorEast ** 2 + priorNorth ** 2 + wind.east[point] ** 2 + wind.north[point] ** 2) / 2
      columnHeat[point] += heat
      projectionHeat[point] += unresolvedJPerM2
      return heat + unresolvedJPerM2
    })
    return { layer: next, wind, heatJPerM2 }
  })
  const columnHeatJPerM2 = areaMean(columnHeat)
  const projectionHeatJPerM2 = areaMean(projectionHeat)
  const latitudeCosines = grid.latitudesRad.map(latitude => Math.cos(latitude))
  const longitudeCosines = grid.longitudesRad.map(longitude => Math.cos(longitude))
  const longitudeSines = grid.longitudesRad.map(longitude => Math.sin(longitude))
  const longitudes = grid.longitudesRad.length
  const torqueX = new Float64Array(grid.points)
  const torqueY = new Float64Array(grid.points)
  const torqueZ = new Float64Array(grid.points)
  for (let point = 0; point < grid.points; point++) {
    const row = Math.floor(point / longitudes)
    const column = point % longitudes
    const eastOnAxis = -momentumEast[point] * grid.latitudeSines[row]
    torqueX[point] = eastOnAxis * longitudeCosines[column] + momentumNorth[point] * longitudeSines[column]
    torqueY[point] = eastOnAxis * longitudeSines[column] - momentumNorth[point] * longitudeCosines[column]
    torqueZ[point] = momentumEast[point] * latitudeCosines[row]
  }
  return { updated, budget: {
    columnHeatJPerM2, projectionHeatJPerM2, workHeatJPerM2: columnHeatJPerM2 + projectionHeatJPerM2,
    kineticLossJPerM2: areaMean(kineticLoss), kineticEnergyScaleJPerM2: areaMean(kineticEnergyScale),
    angularMomentumChangePerRadiusKgPerMS: Math.hypot(areaMean(torqueX), areaMean(torqueY), areaMean(torqueZ)),
    momentumTransferScaleKgPerMS: areaMean(momentumTransferScale), momentumStorageScaleKgPerMS: areaMean(momentumStorageScale),
    maximumIterations, maximumRelativeSolverResidual,
  } }
}
