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
