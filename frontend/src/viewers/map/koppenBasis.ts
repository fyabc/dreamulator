import type { MonthlyClimateData } from '../../api/monthlyClimate'
import { secondsPerClimateDay } from '../../climate-core/climateInput'
import { isOceanCell } from './climateDownscale'
import { classifyKoppenLand, hasKoppenMonths } from './koppenDownscale'
import { climateMonths, referenceMonthDays } from './seasonalClimate'
import type { CVTMesh } from './types'

export function koppenOrbitDays(seconds: number | undefined, mesh: CVTMesh | null, data: MonthlyClimateData | null) {
  if (!mesh || !data || !hasKoppenMonths(data, mesh.cells.length) || !seconds || !Number.isFinite(seconds) ||
      seconds <= 0 || (data.gridId && data.gridId !== mesh.grid?.id)) return null
  return seconds / secondsPerClimateDay
}

type LocalView = { mesh: CVTMesh; rainScale: number }
// Keep the class raster cache key stable across toggles without retaining other worlds.
const views = new WeakMap<CVTMesh, { source: MonthlyClimateData; days: number; sea: number; view: LocalView }>()

/** Fast climate stores equal reference-month totals. Change only the display inputs. */
export function localKoppenView(mesh: CVTMesh, source: MonthlyClimateData, days: number, sea: number): LocalView {
  const cached = views.get(mesh)
  if (cached && cached.source === source && cached.days === days && cached.sea === sea) return cached.view
  const scale = days / (climateMonths * referenceMonthDays)
  if (scale === 1) return { mesh, rainScale: scale }
  const { pMonthly } = source
  const temperatures = new Float64Array(climateMonths)
  const rain = new Float64Array(climateMonths)
  const order = new Uint8Array(climateMonths)
  const cells = mesh.cells.map((cell, index) => {
    if (isOceanCell(cell, sea)) return cell
    for (let month = 0; month < climateMonths; month++) {
      const i = index * climateMonths + month
      if (!Number.isFinite(source.tMonthly[i]) || !Number.isFinite(pMonthly[i])) return cell
      temperatures[month] = source.tMonthly[i]
      rain[month] = Math.max(0, pMonthly[i])
    }
    const code = classifyKoppenLand(temperatures, rain, order, scale)
    return code === cell.koppen_class ? cell : { ...cell, koppen_class: code }
  })
  const view = { mesh: { ...mesh, cells }, rainScale: scale }
  views.set(mesh, { source, days, sea, view })
  return view
}
