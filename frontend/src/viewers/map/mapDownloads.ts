import { isMonthlyLayer } from '../../components/map/climateTime'
import { isSeasonalClimateLayer } from './seasonalClimate'
import type { ColorMode, StaticLayerIndex } from './types'

/** A layer can be selected before its arrays arrive. Keep eager discovery for
 * live worlds and older snapshots without an index. */
export function climateDownloads(index: StaticLayerIndex | undefined, layer: ColorMode | null,
  inspection: ColorMode | null, monthlyMode: boolean, inspectCell: boolean, experimental: boolean) {
  if (!index) return { monthly: true, yearly: true }
  const chart = isMonthlyLayer(inspection) || isMonthlyLayer(layer)
  const classification = layer === 'koppen' || layer === 'ucc'
  return {
    monthly: index.monthly_fields === null || (index.monthly_fields.length > 0 &&
      (monthlyMode || chart || inspectCell || classification || isSeasonalClimateLayer(layer))),
    yearly: index.yearly && (inspectCell || experimental || layer === 'precipitation' || layer === 'ucc'),
  }
}
