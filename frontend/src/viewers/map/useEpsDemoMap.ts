import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { epsPreviewHeight, epsPreviewWidth, makeTemperatureRaster, makeWindGlyphs, makeWindSpeedRaster } from './epsPreviewGrid'
import type { ScalarTexture } from './useMonthlyClimate'
import type { VoronoiCell } from './types'

const noWinds: VoronoiCell[] = []

/** Prepare both map projections from the same live Gaussian grid. */
export function useEpsDemoMap(demo: OurEpsDemo | null) {
  const frame = demo?.displayed ?? null
  const live = frame?.live
  const layer = demo && demo.layers.layers.windSpeed > 0 ? 'windSpeed'
    : demo && demo.layers.layers.temperature > 0 ? 'temperature' : null
  const wind = Boolean(demo && demo.layers.layers.winds > 0)
  const indices = useMemo(() => {
    if (!live) return null
    return Uint16Array.from({ length: epsPreviewWidth * epsPreviewHeight }, (_, pixel) => live.cellIndex(
      -90 + (Math.floor(pixel / epsPreviewWidth) + 0.5) * 180 / epsPreviewHeight,
      (pixel % epsPreviewWidth + 0.5) * 360 / epsPreviewWidth - 180,
    ) ?? 0)
  }, [live])
  const texture = useMemo(() => frame && indices && layer
    ? (layer === 'windSpeed' ? makeWindSpeedRaster : makeTemperatureRaster)(frame, indices) : null,
  [frame, indices, layer])
  useEffect(() => () => texture?.dispose(), [texture])
  const thematic = useMemo<ScalarTexture | null>(() => texture && layer ? { layer, texture } : null, [layer, texture])
  const cells = useMemo(() => frame && wind ? makeWindGlyphs(frame) : noWinds, [frame, wind])
  const lastFrame = useRef<typeof frame>(null)
  const countRenderedFrame = frame?.frame.kind === 'instantaneous' ? demo?.countRenderedFrame : undefined
  const reportGlobeFrame = useCallback(() => {
    if ((texture || wind) && frame && frame !== lastFrame.current) countRenderedFrame?.()
    lastFrame.current = frame
  }, [frame, texture, wind, countRenderedFrame])
  return { thematic, cells, windGridColumns: live?.grid.longitudeCount, reportGlobeFrame, countRenderedFrame }
}
