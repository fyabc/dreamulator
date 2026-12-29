import { useTranslation } from 'react-i18next'
import { reliefStops } from './regionRelief'
import ClimateLegend from '../../components/map/ClimateLegend'

/**
 * Elevation colour scale shared with the global map's status bar, so the
 * legend reads the same from the planet down to a region.  The range is the
 * one the region base image was coloured with.
 */
export default function RegionElevationLegend({ min, max, sea }: { min: number; max: number; sea: number }) {
  if (!(max > min)) return null
  return <ClimateLegend inline layer="terrain" mesh={null} displayingMonthly={false} monthlyMode={false}
    monthlyLoading={false} monthlyData={null} monthIndex={0} yearlyData={null}
    terrainRange={{ minM: min, maxM: max }} seaLevelM={sea} />
}

// The local chart is linear in height. The shaded world uses the square root of height.
function reliefGradient(local: boolean) {
  const stops = reliefStops.map((rgb, i) => {
    const t = i / (reliefStops.length - 1)
    return `rgb(${rgb.join(',')}) ${100 * (local ? t : t * t)}%`
  })
  return `linear-gradient(to right, ${stops.join(', ')})`
}
const chartGradient = reliefGradient(true)
const worldGradient = reliefGradient(false)

export function RegionReliefLegend({ scale, sea, max }: {
  scale?: { low: number; range: number } | null
  sea: number
  max: number
}) {
  const { t } = useTranslation('map')
  const low = scale?.low ?? sea
  const high = scale ? low + scale.range : max
  if (!(high > low)) return null
  const decimals = high - low < 10 ? 1 : 0
  return (
    <span className="rd-relief-key">
      <span>{t(scale ? 'desk.windowElevation' : 'desk.landElevation')}</span>
      {low.toFixed(decimals)}
      <i aria-hidden="true" style={{ background: scale ? chartGradient : worldGradient }} />
      {high.toFixed(decimals)} m
    </span>
  )
}
