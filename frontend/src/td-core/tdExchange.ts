/**
 * Node-bridge entry for the shared TD core (mirrors `climate-core/orogenGridExchange.ts`).
 *
 * Python (`map/td_core.py` via `node_td.mjs`) calls these to obtain the window plan,
 * chart spec and conditioning recipe, and to evaluate scalar reference formulas for
 * parity tests against the numpy adapter. The browser imports the core modules
 * directly and never goes through this exchange.
 */

import {
  aeqInverse,
  boundaryWeights,
  cellToLatlon,
  latlonToCell,
  makeGlobalGrid,
  tangentGridPoint,
} from './tdGeometry.ts'
import { conditionSide, makeStagePlan, repositoryWindowTiles, windowPlan, type WindowSpec } from './tdWindow.ts'
import { conditioningRecipe, lapseRate, precipitationCv, seaLevelTemperature } from './tdConditioning.ts'
import { recipe } from './tdRecipe.ts'

export function chartSpec(radiusKm: number, coarseKm: number) {
  return makeGlobalGrid(radiusKm, coarseKm)
}

export { repositoryWindowTiles }
export { planSelection } from './tdSelection.ts'

export function planWindow(req: {
  window: WindowSpec
  coarseKm: number
  outputPxX?: number
  outputPxY?: number
  pixelsPerCell?: number
  tileCells?: number
  stage?: boolean
}) {
  const plan = windowPlan(req.window, req.coarseKm, {
    outputPxX: req.outputPxX,
    outputPxY: req.outputPxY,
    pixelsPerCell: req.pixelsPerCell,
    tileCells: req.tileCells,
  })
  if (!req.stage) return plan
  const ppc = req.pixelsPerCell ?? recipe.pixelsPerCell
  const originRowPx = plan.origin.row * ppc
  const originColPx = plan.origin.col * ppc
  return { ...plan, stage: makeStagePlan(originRowPx, originColPx, plan.inputSizeX, plan.inputSizeY) }
}

export { conditioningRecipe }

/**
 * Evaluate a scalar reference formula on a list of parameter objects, for parity
 * tests. Each op names a core function; `points` are its positional arguments
 * packed as objects. Returns one result per point.
 */
export function referenceEvaluate(op: string, points: Record<string, number>[]): unknown[] {
  return points.map((p) => {
    switch (op) {
      case 'aeqInverse':
        return aeqInverse(p.centerLat, p.centerLon, p.radiusKm, p.xKm, p.yKm)
      case 'tangentGridPoint':
        return tangentGridPoint(
          p.lat0, p.lon0, p.radiusKm, p.spanXKm, p.spanYKm, p.nX, p.nY, p.ix, p.iy,
        )
      case 'boundaryWeights':
        return boundaryWeights(p.latDeg, p.radiusKm, p.bandKm)
      case 'conditionSide':
        return conditionSide(p.spanKm, p.coarseKm)
      case 'lapseRate':
        return lapseRate(p.annualPrecipMm)
      case 'seaLevelTemperature':
        return seaLevelTemperature(p.tMeanC, p.annualPrecipMm, p.referenceElevM)
      case 'precipitationCv':
        return precipitationCv(p.meanMm, p.stdMm)
      case 'latlonToCell': {
        const charts = makeGlobalGrid(p.radiusKm, p.coarseKm)
        const chart = charts.find((c) => c.chartId === String(p.chartId))!
        return latlonToCell(chart, p.latDeg, p.lonDeg)
      }
      case 'cellToLatlon': {
        const charts = makeGlobalGrid(p.radiusKm, p.coarseKm)
        const chart = charts.find((c) => c.chartId === String(p.chartId))!
        return cellToLatlon(chart, p.row, p.col)
      }
      default:
        throw new Error(`Unknown reference op: ${op}`)
    }
  })
}
