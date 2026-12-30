/**
 * useLayerSource — which data the active main layer comes from, and how to
 * switch it.  The top bar chip (LayerSourceSelect) renders the result.
 */

import { useTranslation } from 'react-i18next'
import { rasterTier, type BaseSource } from '../viewers/map/elevationSource'
import { layerSourcePlan, type LayerSourceKind } from '../viewers/map/layerSource'
import type { PlanetViewState } from '../viewers/map/usePlanetViewState'
import type { useMapDisplayLayers } from '../viewers/map/useMapDisplayLayers'
import type { ColorMode } from '../viewers/map/types'
import type { OurEpsDemo } from '../playground/useOurEpsDemo'
import { activeMainLayerId } from '../components/map/layerStateInit'
import { isEpsScalarLayer } from '../viewers/map/epsScalarLayers'
import { epsSmoothWidth } from '../viewers/map/epsElevation'
import { isSeasonalClimateLayer } from '../viewers/map/seasonalClimate'

export interface LayerSourceOption {
  id: string
  label: string
  /** Hover help: what this source is and how much to trust it. */
  hint: string
  /** Whether the option is unavailable and cannot be selected. */
  disabled?: boolean
}

export interface LayerSourceModel {
  kind: LayerSourceKind
  value: string
  /** One entry makes the chip read-only. */
  options: LayerSourceOption[]
  /** The selected source is still loading or being computed. */
  pending: boolean
  /** The selected source failed to load; the picture fell back to another one. */
  failed: boolean
  failureHint?: string
  onChange: (id: string) => void
}

/** Which sources the selector offers for the active layer, labelled. */
export function useLayerSource(
  vs: PlanetViewState,
  display: ReturnType<typeof useMapDisplayLayers>,
  eps: OurEpsDemo | null,
  epsRaster: { pending: boolean; failed: 'prepare' | 'classify' | null },
): LayerSourceModel | null {
  const { t, i18n } = useTranslation('map')
  const formatCells = (count: number) => new Intl.NumberFormat(i18n.language).format(count)
  if (eps) {
    const layer = activeMainLayerId(eps.layers)
    const grid = eps.displayed?.live.grid
    if (!grid || (!isEpsScalarLayer(layer) && !isSeasonalClimateLayer(layer) && layer !== 'koppen')) return null
    return {
      kind: 'climate',
      value: eps.smooth ? 'smooth' : 'grid',
      options: [
        { id: 'grid', label: t('source.mesh'),
          hint: t('source.hintMesh', { cells: formatCells(grid.longitudeCount * grid.latitudeCentersDeg.length) }) },
        { id: 'smooth', label: t('source.smooth', { tier: rasterTier(epsSmoothWidth) }), hint: t(layer === 'koppen' ? 'source.hintEpsKoppenSmooth'
          : eps.mapField === 'air2m' || eps.mapField === 'surface' ? 'source.hintEpsLapse' : 'source.hintEpsSmooth') },
      ],
      pending: epsRaster.pending,
      failed: Boolean(epsRaster.failed),
      failureHint: t(epsRaster.failed === 'classify' ? 'source.hintEpsKoppenFailed' : 'source.hintEpsLapseFailed'),
      onChange: id => eps.setSmooth(id === 'smooth'),
    }
  }
  const layer = vs.activeMainLayer
  const smoothAvailable = vs.smoothAvailable && display.available.has(layer as ColorMode)
  const plan = layerSourcePlan({
    layer,
    baseSource: vs.baseSource,
    baseOptions: vs.baseSourceOptions,
    terrainBase: vs.terrainSource,
    smooth: vs.downscale,
    smoothAvailable,
    observed: vs.koppenObserved,
    observedRaster: vs.koppenObservedRaster,
    observedDetail: vs.observedDetail && !vs.observedFailed,
  })
  if (!plan) return null

  const spec = vs.meta?.cube_terrain
  const cubeMode = plan.kind === 'terrain' && !!spec && ['auto', 'native', 'preview'].includes(plan.value)
  const cells = formatCells(vs.cvtMesh?.cells.length ?? 0)
  const describe = (id: string): LayerSourceOption => {
    switch (id) {
      case 'auto': return { id, label: t('source.autoCube', { size: vs.cubeTerrain.cube?.size ?? '…' }), hint: t('source.hintAutoCube') }
      case 'preview': return { id, label: t('source.previewCube', { size: spec?.preview }), hint: t('source.hintPreviewCube', { size: spec?.preview }) }
      case 'native': return { id, label: t('source.nativeCube', { size: spec?.size }), hint: t('source.hintNativeCube', { size: spec?.size }) }
      case 'composer': {
        const tier = rasterTier(vs.meshTextureSize.width)
        return { id, label: t('source.composer', { tier }), hint: t('source.hintComposer') }
      }
      case 'truth': return { id, label: t('source.truth', { tier: rasterTier(vs.meta?.truth?.width ?? 0) }), hint: t('source.hintTruth') }
      case 'raster': return {
        id,
        label: t('source.raster', { tier: rasterTier(vs.elevationDims.w) }),
        hint: t('source.hintRaster', { width: vs.elevationDims.w, height: vs.elevationDims.h }),
      }
      case 'mesh': return { id, label: t('source.mesh'), hint: t('source.hintMesh', { cells }) }
      case 'grid': return plan.kind === 'observed'
        ? { id, label: t('source.observedGrid'), hint: t('source.hintObservedGrid') }
        : { id, label: t('source.mesh'), hint: t('source.hintMesh', { cells }) }
      case 'smooth': return {
        id,
        label: t('source.smooth', { tier: rasterTier(Math.min(vs.climateTextureSize.width, 4096)) }),
        hint: t('source.hintSmooth'),
      }
      case 'observedRaster': return { id, label: t('source.observedRaster'), hint: t('source.hintObservedRaster') }
      default: return { id, label: id, hint: '' }
    }
  }
  const options = plan.ids.map(describe)
  const failed = (cubeMode && vs.cubeTerrain.failed) || (plan.value === 'truth' && vs.truthFailed) || (plan.kind === 'observed' && vs.observedFailed && vs.observedDetail)
  const pending = !failed && ((cubeMode && vs.cubeTerrain.pending) || (plan.value === 'truth' && vs.truthPending) ||
    (plan.value === 'composer' && !vs.surfaceBase) ||
    (plan.value === 'smooth' && vs.smoothPending) || (plan.value === 'observedRaster' && vs.observedPending))
  const onChange = (id: string) => {
    if (cubeMode && failed && id === plan.value) void vs.cubeTerrain.retry()
    else if (plan.kind === 'terrain') vs.setBaseSource(id as BaseSource)
    else if (plan.kind === 'climate') vs.setDownscale(id === 'smooth')
    else if (plan.kind === 'observed') vs.setObservedDetail(id === 'observedRaster')
  }
  const failureHint = cubeMode ? t(vs.cubeTerrain.cube ? 'source.cubePreviewFallback' : 'source.cubeFailed') : undefined
  return { kind: plan.kind, value: plan.value, options, pending, failed, failureHint, onChange }
}
