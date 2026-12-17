/**
 * Development overlay for the explore globe: live camera state, frame rate and
 * the tile/timing counters of the explore worker, so loading and registration
 * problems can be read off the screen instead of guessed from a screenshot.
 * Enabled by the settings developer mode (or ?debug=1), never in clean capture
 * mode. The tile coordinate grid is on by default while debugging.
 */

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ExploreTileStats } from './exploreTileProtocol'
import type { ProviderCounters } from './cesiumProviders'
import type { ExploreRegime } from './exploreCamera'

export interface ExploreHudData {
  lat: number
  lon: number
  altKm: number
  headingDeg: number
  pitchDeg: number
  fovDeg: number
  aglM: number
  fps: number
  tilesLoaded: boolean
  firstTileMs: number
  setupMs: number
  stats: ExploreTileStats
  counters: ProviderCounters
  regime: ExploreRegime
  stepM: number
  eyeM: number
  pivot: { lat: number; lon: number } | null
}

const avg = (total: number, count: number) => (count > 0 ? total / count : 0)

export default function ExploreDebugHud({ data, grid, onToggleGrid }: {
  data: ExploreHudData
  grid: boolean
  onToggleGrid: () => void
}) {
  const { t } = useTranslation('map')
  const [copied, setCopied] = useState(false)
  const { stats, counters } = data
  const yesNo = (value: boolean) => (value ? t('explore.debug.yes') : t('explore.debug.no'))
  const lines = [
    `lat ${data.lat.toFixed(5)} lon ${data.lon.toFixed(5)}`,
    `alt ${data.altKm.toFixed(3)} km hdg ${data.headingDeg.toFixed(1)} pitch ${data.pitchDeg.toFixed(1)} fov ${data.fovDeg.toFixed(0)} agl ${data.aglM.toFixed(1)} m`,
    `fps ${data.fps.toFixed(0)} tilesLoaded ${data.tilesLoaded}`,
    `setup ${data.setupMs.toFixed(0)}ms firstTile ${data.firstTileMs.toFixed(0)}ms exchange ${stats.exchangeDecodeMs.toFixed(0)}ms truth ${stats.truthDecodeMs.toFixed(0)}ms`,
    `terrain ${stats.terrainTiles} (${avg(stats.terrainMs, stats.terrainTiles).toFixed(1)}ms) imagery ${stats.imageryTiles} (${avg(stats.imageryMs, stats.imageryTiles).toFixed(1)}ms)`,
    `refined ${stats.refinedTiles} repoFetch ${stats.refinedFetches} (${avg(stats.refinedFetchMs, stats.refinedFetches).toFixed(0)}ms)`,
    `repo ${stats.repoAvailable} truth ${stats.truthReady}`,
    `errors terrain ${counters.terrainErrors} imagery ${counters.imageryErrors}`,
    `regime ${data.regime}${data.pivot ? ` pivot ${data.pivot.lat.toFixed(4)}/${data.pivot.lon.toFixed(4)}` : ''}`,
  ]
  const copy = () => {
    void navigator.clipboard?.writeText(lines.join('\n')).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }).catch(() => setCopied(false))
  }
  return (
    <div className="pointer-events-none absolute bottom-3 left-3 z-[470] w-[19rem] rounded border border-space-border bg-space-panel/90 p-2 font-mono text-[11px] leading-4 text-gray-300">
      <div className="mb-1 flex items-center justify-between">
        <p className="text-neon-cyan">{t('explore.debug.title')}</p>
        <span className="flex items-center gap-1">
          <button type="button" onClick={onToggleGrid} aria-pressed={grid}
            title={t('explore.debug.gridHint')}
            className={`pointer-events-auto rounded border px-1.5 py-0.5 text-[10px] ${grid ? 'border-neon-cyan/60 text-neon-cyan' : 'border-space-border text-gray-300 hover:text-gray-100'}`}>
            {t('explore.debug.grid')}
          </button>
        <button type="button" onClick={copy}
          className="pointer-events-auto rounded border border-space-border px-1.5 py-0.5 text-[10px] text-gray-300 hover:border-neon-cyan/60 hover:text-neon-cyan">
          {copied ? t('explore.debug.copied') : t('explore.debug.copy')}
        </button>
        </span>
      </div>
      <p>lat {data.lat.toFixed(5)} · lon {data.lon.toFixed(5)}</p>
      <p>alt {data.altKm.toFixed(3)} km · hdg {data.headingDeg.toFixed(1)}° · pitch {data.pitchDeg.toFixed(1)}°</p>
      <p>fov {data.fovDeg.toFixed(0)}° · agl {data.aglM.toFixed(1)} m</p>
      <p>fps {data.fps.toFixed(0)} · tiles {yesNo(data.tilesLoaded)} · {t(`explore.regime.${data.regime}`)}</p>
      {data.pivot && <p>pivot {data.pivot.lat.toFixed(4)} / {data.pivot.lon.toFixed(4)}</p>}
      {(data.regime === 'ground' || data.regime === 'fly') && <p>step {data.stepM.toFixed(3)} m · eye {data.eyeM.toFixed(2)} m</p>}
      <p className="mt-1 text-gray-400">{t('explore.debug.timing')}</p>
      <p>setup {data.setupMs.toFixed(0)} ms · first tile {data.firstTileMs.toFixed(0)} ms</p>
      <p>exchange {stats.exchangeDecodeMs.toFixed(0)} ms · truth {stats.truthDecodeMs.toFixed(0)} ms</p>
      <p className="mt-1 text-gray-400">{t('explore.debug.tiles')}</p>
      <p>terrain {stats.terrainTiles} ({avg(stats.terrainMs, stats.terrainTiles).toFixed(1)} ms) · imagery {stats.imageryTiles} ({avg(stats.imageryMs, stats.imageryTiles).toFixed(1)} ms)</p>
      <p>refined {stats.refinedTiles} · repo fetch {stats.refinedFetches} ({avg(stats.refinedFetchMs, stats.refinedFetches).toFixed(0)} ms)</p>
      <p className="mt-1 text-gray-400">{t('explore.debug.source')}</p>
      <p>repo {yesNo(stats.repoAvailable)} · truth {yesNo(stats.truthReady)}</p>
      <p>errors: terrain {counters.terrainErrors} · imagery {counters.imageryErrors}</p>
    </div>
  )
}