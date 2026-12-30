/**
 * useLayerSource — which data the active main layer comes from, and how to
 * switch it.  The top bar chip (LayerSourceSelect) renders the result.
 */

import { useTranslation } from 'react-i18next'
import { truthRasterMeta, type BaseSource } from '../viewers/map/elevationSource'
import { layerSourcePlan, type LayerSourceKind } from '../viewers/map/layerSource'
import type { PlanetViewState } from '../viewers/map/usePlanetViewState'
import type { useMapDisplayLayers } from '../viewers/map/useMapDisplayLayers'
import type { ColorMode } from '../viewers/map/types'
import type { OurEpsDemo } from '../playground/useOurEpsDemo'
import { activeMainLayerId } from '../components/map/layerStateInit'
import { isScalarLayer } from '../viewers/map/scalarLayers'
import { isEpsScalarLayer } from '../viewers/map/epsScalarLayers'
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
        { id: 'smooth', label: t('source.smooth'), hint: t(layer === 'koppen' ? 'source.hintEpsKoppenSmooth'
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
  const scalarGrid = isScalarLayer(layer) ? vs.cvtMesh?.grid : undefined
  const cubeMode = (!!spec && ['auto', 'native', 'preview'].includes(plan.value)) ||
    (!!scalarGrid && plan.value === 'smooth')
  const cells = formatCells(vs.cvtMesh?.cells.length ?? 0)
  const grid = vs.cvtMesh?.grid
  const meshHint = grid ? t('source.hintCubeGrid', { size: grid.face_size, cells }) : t('source.hintMesh', { cells })
  const surface = plan.kind === 'satellite' && grid ? t('source.hintSatelliteCube', { size: grid.face_size }) : ''
  const resolution = (width: number, height: number) => t('source.hintPixels', { width, height })
  const current = vs.cubeTerrain.cube
  const describe = (id: string): LayerSourceOption => {
    switch (id) {
      case 'auto': return {
        id, label: t('source.autoCube'),
        hint: t('source.hintAutoCube', { size: current?.size ?? '…', preview: spec?.preview, native: spec?.size }) + surface,
      }
      case 'preview': return { id, label: t('source.previewCube'), hint: t('source.hintPreviewCube', { size: spec?.preview }) + surface }
      case 'native': return { id, label: t('source.nativeCube'), hint: t('source.hintNativeCube', { size: spec?.size }) + surface }
      case 'composer': {
        const image = vs.surfaceTexture?.image
        return { id, label: t('source.composer'), hint: t('source.hintComposer') +
          (image ? resolution(image.width, image.height) : '') }
      }
      case 'truth': {
        const truth = vs.truthRaster ?? truthRasterMeta(vs.meta)
        return { id, label: t('source.heightSource'), hint: t('source.hintTruth') +
          (truth ? resolution(truth.width, truth.height) : '') }
      }
      case 'raster': return {
        id, label: t('source.originalRaster'),
        hint: t('source.hintRaster', { width: vs.elevationDims.w, height: vs.elevationDims.h }),
      }
      case 'mesh':
      case 'grid': return plan.kind === 'observed'
        ? { id, label: t('source.observedGrid'), hint: t('source.hintObservedGrid') }
        : { id, label: t('source.mesh'), hint: meshHint }
      case 'smooth': return scalarGrid ? {
        id, label: t('source.cubeSmooth'),
        hint: t('source.hintCubeSmooth', { size: scalarGrid.face_size }) +
          (current ? t('source.hintActiveHeight', { size: current.size }) : ''),
      } : {
        id, label: t('source.smooth'),
        hint: t('source.hintSmooth') + resolution(Math.min(vs.climateTextureSize.width, 4096), Math.min(vs.climateTextureSize.height, 2048)),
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
    else if (plan.kind === 'terrain' || plan.kind === 'satellite') vs.setBaseSource(id as BaseSource)
    else if (plan.kind === 'climate') vs.setDownscale(id === 'smooth')
    else if (plan.kind === 'observed') vs.setObservedDetail(id === 'observedRaster')
  }
  const fallback = scalarGrid ? 'source.cubeScalarFallback' : 'source.cubeFailed'
  const failureHint = cubeMode ? t(vs.cubeTerrain.cube ? 'source.cubePreviewFallback' : fallback) : undefined
  return { kind: plan.kind, value: plan.value, options, pending, failed, failureHint, onChange }
}
