import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { LoadingGlobe } from '../../viewers/map/LoadingGlobe'
import type { PlanetViewState } from '../../viewers/map/usePlanetViewState'

type LoadingState = Pick<PlanetViewState, 'meta' | 'elevation' | 'elevationDims' | 'currentPlanetName'
  | 'activeMainLayer' | 'cubeTerrain' | 'satelliteAvailable' | 'surfaceTexture' | 'mapLoadError'>

/** Keep the same preview while the renderer mounts. Texture allocation alone
 * does not guarantee that the browser has a visible frame. */
export default function MapDataLoading({ view, painted, globe, clean, layerButton }: {
  view: LoadingState; painted: boolean; globe?: boolean; clean: boolean; layerButton: boolean
}) {
  const { t } = useTranslation('map')
  const { elevation, elevationDims: { w, h }, meta } = view
  const raster = useMemo(() => elevation && w && h ? { data: elevation, w, h } : undefined, [elevation, w, h])
  const [finished, setFinished] = useState(false)
  useEffect(() => {
    if (!painted) {
      setFinished(false)
      return
    }
    // Release the canvas after the fade. This never delays pointer input.
    const timer = window.setTimeout(() => setFinished(true), 180)
    return () => window.clearTimeout(timer)
  }, [painted])

  if (painted && finished) {
    // The renderer can show interactive relief before the satellite composer
    // returns. Identify that fallback without obscuring the controls.
    if (clean || view.activeMainLayer !== 'satellite' || !view.satelliteAvailable || view.cubeTerrain.cube?.surface || view.cubeTerrain.failed || view.surfaceTexture || view.mapLoadError) return null
    return <div role="status" className={`pointer-events-none absolute top-3 z-10 w-fit rounded-full border border-space-border bg-space-bar/95 px-3 py-1 text-xs text-space-text
      ${layerButton ? 'left-12' : 'left-3'}`}>
      {t('label.terrainPreview')}
    </div>
  }

  return <div data-map-loading={painted ? 'handoff' : raster && meta ? 'terrain' : 'data'}
    aria-hidden={painted} className={`pointer-events-none absolute inset-0 z-40 flex flex-col items-center justify-center overflow-hidden text-space-text ${painted ? 'opacity-0 motion-safe:transition-opacity motion-safe:duration-150' : ''}`}
    style={{ containerType: 'size', background: 'radial-gradient(ellipse at 50% 40%, #122a40, #080f1b 60%, #050a12)' }}>
    <LoadingGlobe meta={meta} elevation={raster} lat={0} lon={globe ? -90 : 0} />
    <div className="mt-8 max-w-full px-4 text-center">
      <div className="mb-1 min-h-6 truncate font-semibold text-neon-cyan">{view.currentPlanetName}</div>
      <div role="status" className="text-sm text-gray-300">
        {t(!raster || !meta ? 'label.mapDataLoading' : globe ? 'label.preparingGlobe' : 'label.preparingMap')}
      </div>
    </div>
  </div>
}
