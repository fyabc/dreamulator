/**
 * Browser view of the five-chart global refinement grid.
 *
 * The geometry now lives in the shared TD core (`td-core/tdGeometry.ts`), the single
 * source consumed by the browser, the Node bridge and the parity-pinned numpy
 * adapter. This module re-exports it so existing callers keep their import path,
 * and adds the selection-origin helper used to anchor browser TD tiles at global
 * cell coordinates (so overlapping windows and the server repository agree).
 */

export type { RefinementChart, CellOrigin } from '../../td-core/tdGeometry.ts'
export {
  makeGlobalGrid,
  selectChart,
  latlonToCell,
  cellToLatlon,
} from '../../td-core/tdGeometry.ts'

import {
  type CellOrigin,
  latlonToCell,
  makeGlobalGrid,
  selectChart,
} from '../../td-core/tdGeometry.ts'

/** Global cell origin of a selection's top-left corner, floored to whole cells. */
export function windowCellOrigin(window: { centerLat: number; centerLon: number; extentKmX: number; extentKmY: number; radiusKm: number },
  coarseKm: number, kmToLonLat: (x: number, y: number) => { lat: number; lon: number }): CellOrigin {
  const charts = makeGlobalGrid(window.radiusKm, coarseKm)
  const chart = selectChart(charts, window.centerLat)
  const topLeft = kmToLonLat(-window.extentKmX / 2, window.extentKmY / 2)
  const cell = latlonToCell(chart, topLeft.lat, topLeft.lon)
  return { row: Math.floor(cell.row), col: Math.floor(cell.col) }
}