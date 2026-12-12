import { useCallback, useEffect, useMemo, useRef } from 'react'
import { DataTexture, FloatType, RedFormat } from 'three'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { epsTemperatureField, type EpsMeanFrame } from '../../playground/epsLiveClimate'
import { epsPreviewHeight, epsPreviewWidth, makeGridTemperatureRaster, makeWindGlyphs, makeWindSpeedRaster,
  makeEpsSmoothGrid, makeEpsSmoothPalette, makeEpsSmoothField } from './epsPreviewGrid'
import { epsGaussianColumns, epsGridValue, epsLapseRate, epsLapseRates, epsSmoothHeight, epsSmoothWidth, prepareEpsLapse } from './epsElevation'
import { makeTexture } from './layerBakes'
import type { ScalarTexture } from './useMonthlyClimate'
import type { VoronoiCell } from './types'

const noRaster = { deltaM: null, koppen: null, failed: null }
const noWinds: VoronoiCell[] = []

/** Share the live fields, lapse correction and annual map between both viewers. */
export function useEpsDemoMap(demo: OurEpsDemo | null) {
  const frame = demo?.displayed ?? null
  const live = frame?.live
  const layer = demo && demo.layers.layers.windSpeed > 0 ? 'windSpeed'
    : demo && demo.layers.layers.temperature > 0 ? 'temperature' : null
  const showKoppen = Boolean(demo && demo.layers.layers.koppen > 0)
  const wind = Boolean(demo && demo.layers.layers.winds > 0)
  const smooth = Boolean(demo?.smooth)
  const model = demo?.terrain ?? null
  const temperatureKind = demo?.temperatureKind ?? 'lowest'
  const { deltaM, koppen, failed } = demo?.mapRaster ?? noRaster
  const regression = useMemo(() => live && model ? prepareEpsLapse(live.grid, model) : null, [live, model])
  const temperatureK = frame && epsTemperatureField(frame.frame, temperatureKind)
  const correctHeight = layer === 'temperature' && temperatureKind !== 'lowest'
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
  const palette = useMemo(() => layer && smooth ? makeEpsSmoothPalette(layer) : null, [layer, smooth])
  useEffect(() => () => grid?.rows.dispose(), [grid])
  useEffect(() => () => palette?.dispose(), [palette])
  const texture = useMemo(() => {
    if (!frame || !layer || !indices) return null
    if (grid) return makeEpsSmoothField(frame, layer, grid, temperatureK ?? undefined, lapse)
    if (layer === 'windSpeed') return makeWindSpeedRaster(frame, indices)
    return temperatureK ? makeGridTemperatureRaster(temperatureK, indices) : null
  }, [frame, indices, layer, grid, temperatureK, lapse])
  useEffect(() => () => texture?.dispose(), [texture])
  const thematic = useMemo<ScalarTexture | null>(() => texture && layer
    ? { layer, texture, epsSmooth: grid && palette ? { ...grid, palette, heightDelta: lapse ? heightDelta : undefined } : undefined }
    : null, [layer, texture, grid, palette, lapse, heightDelta])
  const koppenTexture = useMemo(() => {
    if (!showKoppen || !koppen || !indices) return null
    if (smooth) return makeTexture(koppen.smooth, epsSmoothWidth, epsSmoothHeight, { nearestMag: true })
    const pixels = new Uint8Array(indices.length * 4)
    for (let i = 0; i < indices.length; i++) pixels.set(koppen.native.subarray(indices[i] * 4, indices[i] * 4 + 4), i * 4)
    return makeTexture(pixels, epsPreviewWidth, epsPreviewHeight, { nearestMag: true })
  }, [showKoppen, koppen, indices, smooth])
  useEffect(() => () => koppenTexture?.dispose(), [koppenTexture])

  const sampleColumns = useMemo(() => live && smooth ? epsGaussianColumns(live.grid, epsSmoothWidth) : null, [live, smooth])
  /** Match a point readout to the selected map field and the displayed detail. */
  const sampleTemperature = (lat: number, lon: number, mean?: EpsMeanFrame) => {
    const field = mean ? epsTemperatureField(mean, temperatureKind) : temperatureK
    if (!live || !field) return null
    if (layer !== 'temperature' || !grid || !sampleColumns) {
      const index = live.cellIndex(lat, lon)
      return index == null ? null : field[index] - 273.15
    }
    const x = Math.floor((((lon + 180) % 360 + 360) % 360) * epsSmoothWidth / 360)
    const y = Math.max(0, Math.min(epsSmoothHeight - 1, Math.floor((lat + 90) * epsSmoothHeight / 180)))
    const row = grid.rowCoordinates[y]
    const sample = (values: Parameters<typeof epsGridValue>[0]) => epsGridValue(values, grid.columns, grid.latitudes, sampleColumns[x], row)
    const height = deltaM?.[y * epsSmoothWidth + x] ?? 0
    const rate = height && correcting && regression
      ? sample(!mean && lapse ? lapse : cell => epsLapseRate(field, regression, cell))
      : 0
    return sample(field) - 273.15 - rate * height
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
    sampleTemperature, koppenTexture, koppenYear: koppen?.year, pending, failed: showKoppen || (smooth && correctHeight && failed === 'prepare') ? failed : null }
}
