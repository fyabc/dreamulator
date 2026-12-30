import { useCallback, useEffect, useMemo, useRef } from 'react'
import { DataTexture, FloatType, RedFormat } from 'three'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { epsTemperatureField, epsWindSpeedAt, type EpsMeanFrame } from '../../playground/epsLiveClimate'
import { epsPreviewHeight, epsPreviewWidth, makeEpsGridRaster, makeWindGlyphs,
  makeEpsSmoothGrid, makeEpsSmoothField } from './epsPreviewGrid'
import { makeScalarPalette } from './scalarPalette'
import { epsGaussianColumns, epsGridValue, epsLapseRate, epsLapseRates, epsRasterPixel,
  epsSmoothHeight, epsSmoothWidth, prepareEpsLapse } from './epsElevation'
import { makeTexture } from './layerBakes'
import { koppenClassColor } from './koppenDownscale'
import { epsHydrologyValues, epsMapFieldScale, isEpsHydrologyLayer, isEpsScalarLayer, isEpsTemperatureField,
  type EpsHydrologyLayer } from './epsScalarLayers'
import { epsMapDiagnosticValues, isEpsMapDiagnostic } from '../../eps/mapDiagnostics'
import { activeMainLayerId } from '../../components/map/layerStateInit'
import type { ScalarTexture } from './useMonthlyClimate'
import type { VoronoiCell } from './types'
import { isSeasonalClimateLayer } from './seasonalClimate'
import { scalarScale } from './scalarLayers'

const noRaster = { deltaM: null, koppen: null, failed: null }
const noWinds: VoronoiCell[] = []

/** Share the live fields, lapse correction and annual map between both viewers. */
export function useEpsDemoMap(demo: OurEpsDemo | null) {
  const frame = demo?.displayed ?? null
  const live = frame?.live
  const activeLayer = demo ? activeMainLayerId(demo.layers) : null
  const seasonalLayer = isSeasonalClimateLayer(activeLayer) ? activeLayer : null
  const seasonValues = demo?.seasonalValues
  const layer = isEpsScalarLayer(activeLayer) ? activeLayer : seasonalLayer
  const showKoppen = Boolean(demo && demo.layers.layers.koppen > 0)
  const wind = Boolean(demo?.showLowestWind && demo.layers.layers.winds > 0)
  const smooth = Boolean(demo?.smooth)
  const model = demo?.terrain ?? null
  const temperatureKind = demo?.temperatureKind ?? 'lowest'
  const mapField = demo?.mapField ?? null
  const mapTemperature = isEpsTemperatureField(mapField)
  const { deltaM, koppen, failed } = demo?.mapRaster ?? noRaster
  const regression = useMemo(() => live && model ? prepareEpsLapse(live.grid, model) : null, [live, model])
  const temperatureK = frame && epsTemperatureField(frame.frame, temperatureKind)
  const correctHeight = mapField === 'air2m' || mapField === 'surface'
  const correcting = smooth && correctHeight && deltaM !== null
  const lapse = useMemo(() => correcting && temperatureK && regression ? epsLapseRates(temperatureK, regression) : null,
    [correcting, temperatureK, regression])
  const heightDelta = useMemo(() => {
    if (!deltaM) return undefined
    const texture = new DataTexture(deltaM, epsSmoothWidth, epsSmoothHeight, RedFormat, FloatType)
    texture.needsUpdate = true
    return texture
  }, [deltaM])
  useEffect(() => () => heightDelta?.dispose(), [heightDelta])

  const indices = useMemo(() => {
    if (!live) return null
    return Uint16Array.from({ length: epsPreviewWidth * epsPreviewHeight }, (_, pixel) => live.cellIndex(
      -90 + (Math.floor(pixel / epsPreviewWidth) + 0.5) * 180 / epsPreviewHeight,
      (pixel % epsPreviewWidth + 0.5) * 360 / epsPreviewWidth - 180,
    ) ?? 0)
  }, [live])
  const grid = useMemo(() => live && smooth ? makeEpsSmoothGrid(live.grid) : null, [live, smooth])
  const period = demo?.period ?? 'current'
  const pressurePa = demo?.runEnvironment?.forcing.seaLevelPressurePa
  const diagnostic = isEpsMapDiagnostic(mapField) ? mapField : null
  const diagnosticLevel = demo?.diagnosticLevel ?? 1
  const scale = useMemo(() => seasonalLayer ? scalarScale(seasonalLayer, false)
    : mapField ? epsMapFieldScale(mapField, period, pressurePa) : null, [seasonalLayer, mapField, period, pressurePa])
  const palette = useMemo(() => scale && smooth ? makeScalarPalette(scale) : null, [scale, smooth])
  useEffect(() => () => grid?.rows.dispose(), [grid])
  useEffect(() => () => palette?.dispose(), [palette])
  const texture = useMemo(() => {
    if (!frame || !layer || !indices || !scale) return null
    const { frame: snapshot } = frame
    const field = seasonalLayer ? seasonValues
      : diagnostic ? epsMapDiagnosticValues(snapshot.diagnostics, diagnostic, diagnosticLevel)
      : isEpsHydrologyLayer(mapField) ? epsHydrologyValues(snapshot, mapField)
      : mapField === 'windSpeed' ? snapshot.kind === 'mean' ? snapshot.windSpeedMs
        : Float32Array.from(snapshot.lowestLayerWindEastMs, (_, index) => epsWindSpeedAt(snapshot, index)!)
      : temperatureK
    if (!field) return null
    const offset = mapTemperature ? -273.15 : 0
    return grid ? makeEpsSmoothField(field, grid, scale, offset, lapse)
      : makeEpsGridRaster(field, indices, scale, offset)
  }, [frame, indices, layer, grid, temperatureK, lapse, scale, diagnostic, diagnosticLevel, mapField, mapTemperature, seasonalLayer, seasonValues])
  useEffect(() => () => texture?.dispose(), [texture])
  const thematic = useMemo<ScalarTexture | null>(() => texture && layer
    ? { layer, texture, epsSmooth: grid && palette ? { ...grid, palette, heightDelta: lapse ? heightDelta : undefined,
      logMax: scale?.log ? scale.max : undefined } : undefined }
    : null, [layer, texture, grid, palette, lapse, heightDelta, scale])
  const koppenTexture = useMemo(() => {
    if (!showKoppen || !koppen || !indices) return null
    const width = smooth ? epsSmoothWidth : epsPreviewWidth
    const height = smooth ? epsSmoothHeight : epsPreviewHeight
    const colors = koppen.codes.map(code => parseInt((koppenClassColor(code) ?? '#426082').slice(1), 16))
    const pixels = new Uint8Array(width * height * 4)
    for (let i = 0; i < width * height; i++) {
      const rgb = colors[smooth ? koppen.smooth[i] : koppen.native[indices[i]]]
      const offset = i * 4
      pixels[offset] = rgb >> 16
      pixels[offset + 1] = rgb >> 8
      pixels[offset + 2] = rgb
      pixels[offset + 3] = 255
    }
    return makeTexture(pixels, width, height, { nearestMag: true })
  }, [showKoppen, koppen, indices, smooth])
  useEffect(() => () => koppenTexture?.dispose(), [koppenTexture])

  /** Read the exact class index painted for this location and detail level. */
  const sampleKoppen = (lat: number, lon: number) => {
    if (!koppen || !indices) return null
    const width = smooth ? epsSmoothWidth : epsPreviewWidth
    const pixel = epsRasterPixel(lat, lon, width, smooth ? epsSmoothHeight : epsPreviewHeight)
    if (!pixel) return null
    const offset = pixel.y * width + pixel.x
    const code = koppen.codes[smooth ? koppen.smooth[offset] : koppen.native[indices[offset]]]
    return code ? { code, year: koppen.year } : null
  }

  const sampleColumns = useMemo(() => live && smooth ? epsGaussianColumns(live.grid, epsSmoothWidth) : null, [live, smooth])
  /** Reuse the display grid when reading a smoothed field under the cursor. */
  const sampleFine = (x: number, y: number, values: Parameters<typeof epsGridValue>[0]) =>
    grid && sampleColumns ? epsGridValue(values, grid.columns, grid.latitudes, sampleColumns[x], grid.rowCoordinates[y]) : NaN

  /** Read the same whole-orbit field at the selected location and detail level. */
  const sampleSeasonal = (lat: number, lon: number) => {
    if (!live || !seasonalLayer || !seasonValues) return null
    if (grid && sampleColumns) {
      const pixel = epsRasterPixel(lat, lon, epsSmoothWidth, epsSmoothHeight)
      return pixel ? sampleFine(pixel.x, pixel.y, seasonValues) : null
    }
    const index = live.cellIndex(lat, lon)
    return index == null ? null : seasonValues[index]
  }

  const sampleHydrology = (fieldLayer: EpsHydrologyLayer, lat: number, lon: number, mean?: EpsMeanFrame) => {
    const values = epsHydrologyValues(mean ?? frame?.frame, fieldLayer)
    if (!live || !values) return null
    if (mapField === fieldLayer && grid && sampleColumns) {
      const pixel = epsRasterPixel(lat, lon, epsSmoothWidth, epsSmoothHeight)
      return pixel ? sampleFine(pixel.x, pixel.y, values) : null
    }
    const index = live.cellIndex(lat, lon)
    return index == null ? null : values[index]
  }

  /** Use the same EPS interpolation for diagnostic values and the map colour. */
  const sampleDiagnostic = (lat: number, lon: number, mean?: EpsMeanFrame) => {
    if (!diagnostic) return null
    const values = epsMapDiagnosticValues((mean ?? frame?.frame)?.diagnostics, diagnostic, diagnosticLevel)
    if (!live || !values) return null
    if (grid && sampleColumns) {
      const pixel = epsRasterPixel(lat, lon, epsSmoothWidth, epsSmoothHeight)
      return pixel ? sampleFine(pixel.x, pixel.y, values) : null
    }
    const index = live.cellIndex(lat, lon)
    return index == null ? null : values[index]
  }

  /** Match a point readout to the selected map field and the displayed detail. */
  const sampleTemperature = (lat: number, lon: number, mean?: EpsMeanFrame) => {
    const field = mean ? epsTemperatureField(mean, temperatureKind) : temperatureK
    if (!live || !field) return null
    if (!mapTemperature || !grid || !sampleColumns) {
      const index = live.cellIndex(lat, lon)
      return index == null ? null : field[index] - 273.15
    }
    const pixel = epsRasterPixel(lat, lon, epsSmoothWidth, epsSmoothHeight)
    if (!pixel) return null
    const { x, y } = pixel
    const height = deltaM?.[y * epsSmoothWidth + x] ?? 0
    const rate = height && correcting && regression
      ? sampleFine(x, y, !mean && lapse ? lapse : cell => epsLapseRate(field, regression, cell))
      : 0
    return sampleFine(x, y, field) - 273.15 - rate * height
  }

  const cells = useMemo(() => frame && wind ? makeWindGlyphs(frame) : noWinds, [frame, wind])
  const lastFrame = useRef<typeof frame>(null)
  const countRenderedFrame = frame?.frame.kind === 'instantaneous' ? demo?.countRenderedFrame : undefined
  const reportGlobeFrame = useCallback(() => {
    if ((texture || wind) && frame && frame !== lastFrame.current) countRenderedFrame?.()
    lastFrame.current = frame
  }, [frame, texture, wind, countRenderedFrame])
  const pending = showKoppen ? !failed && koppen?.year !== demo?.koppenYear?.year
    : Boolean(smooth && correctHeight && !failed && !deltaM && model)
  return { thematic, cells, windGridColumns: live?.grid.longitudeCount, reportGlobeFrame, countRenderedFrame,
    sampleTemperature, sampleHydrology, sampleDiagnostic, sampleSeasonal, sampleKoppen, koppenTexture, koppenYear: koppen?.year, pending,
    failed: showKoppen || (smooth && correctHeight && failed === 'prepare') ? failed : null }
}
