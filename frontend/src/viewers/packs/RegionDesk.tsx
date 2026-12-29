import { useEffect, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { contextSample } from './regionGround'
import { isStaticMode } from '../../api/mode'
import AtlasIcon from '../../components/AtlasIcon'
import { CleanModeButton, CleanModeExitButton } from '../../components/map/CleanModeControls'
import { regionPackWindow, type RegionWindow } from '../map/regionWindow'
import type { LonLat } from '../map/utils/mapCoords'
import type { WindowEntry } from '../../projects/windowIndex'
import { waterQualityKey } from '../../api/terrainWater'
import { contains, type Desk, type Panel } from './useRegionDesk'
import { sheetRegion } from './regionSheet'
import { regionFieldAt } from './regionPackLayers'
import { scaleBar, scaleLabel } from './regionScaleBar'
import './regionDesk.css'

interface Props {
  desk: Desk
  selection: RegionWindow
  worldScale: string
  legend: ReactNode
  radius: number
  backTo: string
  explore: string
  children: ReactNode
  layerSource: ReactNode
  layers: ReactNode
  jointTools: ReactNode
  regionTools: ReactNode
  repositoryControls: ReactNode
  repoOverlay: ReactNode
  exporter: ReactNode
  inspector: ReactNode
  hover: LonLat | null
  point: LonLat | null
  onClearPoint: () => void
  update: (next: RegionWindow) => void
  locked: boolean
  kmPerPx?: number
  legacy?: string
}

const coords = (p: LonLat) => p.lat.toFixed(4) + '°, ' + p.lon.toFixed(4) + '°'
const size = (s: RegionWindow) => +s.spanKm.toFixed(3) + ' × ' + +(s.spanKmY ?? s.spanKm).toFixed(3) + ' km'

function NumberField({
  label,
  value,
  min,
  max,
  change,
}: {
  label: string
  value: number
  min: number
  max: number
  change: (v: number) => void
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        step="any"
        min={min}
        max={max}
        key={value}
        defaultValue={+value.toFixed(7)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
        }}
        onBlur={(e) => {
          const input = e.currentTarget
          if (!input.validity.valid || !Number.isFinite(input.valueAsNumber))
            input.value = String(+value.toFixed(7))
          else if (input.valueAsNumber !== +value.toFixed(7)) change(input.valueAsNumber)
        }}
      />
    </label>
  )
}

export default function RegionDesk({
  desk: d,
  selection,
  radius,
  backTo,
  worldScale,
  legend,
  explore,
  children,
  layerSource,
  layers,
  jointTools,
  regionTools,
  repositoryControls,
  repoOverlay,
  exporter,
  inspector,
  hover,
  point,
  onClearPoint,
  update,
  locked,
  kmPerPx,
  legacy,
}: Props) {
  const { t } = useTranslation('map')
  const [params, setParams] = useSearchParams()
  const clean = params.get('clean') === '1'
  const setClean = (v: boolean) => {
    const next = new URLSearchParams(params)
    if (v) next.set('clean', '1')
    else next.delete('clean')
    setParams(next, { replace: true })
  }
  const [expanded, expand] = useState(false)
  const [fold, collapse] = useState(false)
  const [ratio, lock] = useState(false)
  const { panel, show } = d
  useEffect(() => {
    collapse(false)
  }, [panel, point])
  const open = (next: Panel) => {
    if (next !== 'probe') {
      onClearPoint()
      d.mark(undefined)
    }
    d.highlight(undefined)
    collapse(false)
    show(next === panel ? '' : next)
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
        if (clean) setClean(false)
        else open('')
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })
  const inside = (e: WindowEntry) => contains(regionPackWindow(sheetRegion(e), radius), d.view)
  const here = d.nearby.filter(inside)
  const other = d.nearby.filter((e) => !inside(e))
  const visible = new Set(d.nearby)
  const list = (label: string, entries: WindowEntry[]) =>
    entries.length > 0 && (
      <section>
        <h4>{label}</h4>
        {entries.map((e) => (
          <button
            key={e.digest}
            type="button"
            className="rd-result"
            aria-pressed={d.pick?.digest === e.digest}
            onClick={() => d.highlight(e)}
          >
            <strong>
              {d.name(e)} · {size(sheetRegion(e))}
            </strong>
            <small>{coords(e.view)}</small>
            <small>
              {t(waterQualityKey(e.water_mode))} · {e.digest.slice(0, 10)}
              {e.fallback && ' · ' + t('desk.downgraded')}
              {d.current === e && ' · ' + t('desk.active')}
            </small>
          </button>
        ))}
      </section>
    )
  const outside = d.cut && !contains(d.cut.frame, d.view)
  const probe = d.cut && point && regionFieldAt(point, d.cut.frame, d.cut.raster)
  const spot = point && d.cut && d.relief && regionFieldAt(point, d.cut.frame, d.relief.raster)
  const body = spot && d.relief ? d.relief.mask[spot.row * d.relief.raster.width + spot.col] : 0
  const sourceAt = (at: LonLat) => {
    if (!d.reduced && d.cut && contains(d.cut.frame, at)) return d.label + ' · ' + d.quality
    const tier = contextSample(d.terrain?.ground, at)?.tier
    return tier ? tier.replace('m', ' m') + (d.reduced ? '' : ' · ' + t('desk.context')) : t('desk.world')
  }
  const nearbyGround = point && !probe && contextSample(d.terrain?.ground, point)
  const quality = sourceAt(d.view)
  const scale = kmPerPx && scaleBar(kmPerPx)
  const max = Math.min(Math.PI * radius - 0.001, 6000)
  const width = selection.spanKm,
    height = selection.spanKmY ?? width
  const changeSize = (w: number, h: number) => {
    if (Math.max(w, h) <= max && Math.min(w, h) >= 0.1) update({ ...selection, spanKm: w, spanKmY: h })
  }
  const tool = (name: Panel, icon: Parameters<typeof AtlasIcon>[0]['name']) => (
    <button
      type="button"
      title={t('desk.' + name)}
      className="atlas-tool-button"
      aria-pressed={panel === name}
      data-tutorial-anchor={name === 'refine' ? 'regionTools' : name === 'more' ? 'regionMore' : undefined}
      onClick={() => open(name)}
    >
      <AtlasIcon name={icon} className="size-4" />
      {name !== 'more' && t('desk.' + name)}
    </button>
  )
  const go = (
    <Link className="atlas-tool-button" to={explore}>
      <AtlasIcon name="compass" className="size-4" />
      {t('desk.explore')}
    </Link>
  )
  const levels = d.terrain?.ground.levels
  return (
    <div data-band={levels && (levels[levels.length - 1]?.tier ?? 'truth')} data-terrain={d.terrain ? 'continuous' : undefined} className={'rd ' + (clean ? 'fixed inset-0 z-40' : 'atlas-workbench')}>
      {!clean && (
        <header className="rd-head">
          <Link to={backTo} title={t('regionWindow.back')} className="atlas-tool-button">
            <AtlasIcon name="back" className="size-4" />
          </Link>
          <strong className="rd-desktop">{t('desk.title')}</strong>
          <button
            type="button"
            data-tutorial-anchor="tierSwitch"
            className="atlas-tool-button rd-source"
            title={t('desk.source')}
            onClick={() => open('source')}
          >
            <span className="truncate">{legacy || d.label}</span>
            <AtlasIcon name="chevronDown" className="size-4" />
          </button>
          <div className="grow rd-desktop" />
          {tool('refine', 'terrainRefinement')}
          <div className="rd-desktop flex gap-2">
            {go}
            {tool('export', 'download')}
          </div>
          {tool('more', 'more')}
        </header>
      )}
      <div className="rd-work">
        <div className="rd-main">
          <div className="relative isolate min-h-0 flex-1 overflow-hidden">
            {children}
            {!clean && (
              <>
                <div className="absolute left-3 top-3 z-[475] flex gap-2">{tool('layers', 'layers')}</div>
                {(d.failed || d.unavailable || d.loading) && (
                  <div role="status" className="rd-msg">
                    {d.loading ? t('desk.loading') : t('desk.unavailable')}
                    {!d.loading && (
                      <>
                        <button onClick={d.retry}>{t('packs.export.retry')}</button>
                        <button onClick={() => open('source')}>{t('desk.source')}</button>
                        <button onClick={() => d.activate()}>{t('desk.world')}</button>
                      </>
                    )}
                  </div>
                )}
                <div className="rd-keys">
                  {legend}
                  {scale ? (
                    <span className="rd-scale">
                      <i style={{ width: scale.px }} />
                      {scaleLabel(scale.km)}
                    </span>
                  ) : null}
                </div>
                <span className="rd-coords">{coords(hover ?? d.view)}</span>
              </>
            )}
          </div>
          {!clean && (
            <footer className="rd-foot">
              <button className="text-neon-cyan" onClick={() => open('info')}>
                {legacy || sourceAt(hover ?? d.view)} ▴
              </button>
              <span>
                {d.contextFailed ? <button onClick={d.retryContext}>{t('desk.contextRetry')}</button> :
                  d.editing ? size(selection) : d.contextLoading ? t('desk.contextLoading') :
                  d.preview ? t('desk.preview') : d.reduced ? t('desk.coarser') : ''}
              </span>
              <span className="rd-desktop ml-auto">{t(d.editing ? 'desk.editHint' : 'desk.hint')}</span>
            </footer>
          )}
        </div>
        <aside hidden={clean || !panel} className={'rd-pane ' + (fold ? 'rd-fold' : '')}>
          <div className="rd-bar">
            <strong>{t('desk.' + panel)}</strong>
            <button className="rd-fold-btn" onClick={() => collapse(!fold)} title={t('desk.fold')}>
              <AtlasIcon name="chevronDown" className="size-4" />
            </button>
            <button onClick={() => open('')} title={t('desk.close')}>
              <AtlasIcon name="close" className="size-4" />
            </button>
          </div>
          <div className="rd-scroll">
            {panel === 'more' && (
              <>
                {go}
                {tool('export', 'download')}
                {tool('info', 'help')}
                {repositoryControls}
                <CleanModeButton onEnter={() => setClean(true)} />
              </>
            )}
            {panel === 'source' && (
              <>
                <button className="atlas-tool-button" onClick={() => d.activate()}>
                  {t('desk.world')}
                </button>
                {!d.entries.length && !d.loading && <p>{t('desk.empty')}</p>}
                {list(t('desk.here'), here)}
                {list(t('desk.nearby'), other)}
                {d.entries.length > d.nearby.length && (
                  <details onToggle={(e) => expand(e.currentTarget.open)}>
                    <summary>{t('desk.elsewhere')}</summary>
                    {expanded &&
                      list(
                        t('desk.elsewhere'),
                        d.entries.filter((e) => !visible.has(e)),
                      )}
                  </details>
                )}
                <h4>{t('desk.other')}</h4>
                {layerSource}
                {repositoryControls}
              </>
            )}
            {panel === 'layers' && (
              <div data-tutorial-anchor="layerPanel">
                {(
                  [
                    [d.shade, d.setShade, 'shade'],
                    [d.bounds, d.setBounds, 'bounds'],
                    [d.water, d.setWater, 'water'],
                    [d.contours, d.setContours, 'contours'],
                  ] as const
                ).map(([on, set, key]) => (
                  <label className="rd-toggle" key={key}>
                    {t('desk.' + key)}
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!d.cut && (key === 'water' || key === 'contours')}
                      onChange={() => set(!on)}
                    />
                  </label>
                ))}
                {layers}
              </div>
            )}
            {panel === 'probe' && point && (
              <>
                <strong>{coords(point)}</strong>
                {probe ? (
                  <>
                    <h3>
                      {t(
                        d.river
                          ? d.river.regime
                            ? 'desk.seasonal'
                            : 'desk.perennial'
                          : body === 1
                            ? 'desk.ocean'
                            : body === 2
                              ? 'desk.lake'
                              : 'desk.land',
                      )}
                    </h3>
                    <b className="text-2xl text-neon-cyan">{Math.round(probe.value).toLocaleString()} m</b>
                    {d.river && <p>{t('desk.flowTip', { flow: +d.river.flow.toPrecision(3) })}</p>}
                    <p>
                      {d.label} · {d.quality}
                    </p>
                  </>
                ) : nearbyGround && point ? (
                  <>
                    <b className="text-2xl text-neon-cyan">{nearbyGround.weight > .999 ? Math.round(nearbyGround.value).toLocaleString() + ' m' : '—'}</b>
                    <p>{sourceAt(point)}</p>
                    <p>{t('desk.contextNote')}</p>
                  </>
                ) : inspector}
                {go}
              </>
            )}
            {panel === 'info' && (
              <>
                <b>{coords(d.view)}</b>
                <p>{legacy || quality}</p>
                {outside && contextSample(d.terrain?.ground, d.view)
                  ? <p>{t('desk.contextNote')}</p>
                  : (!d.cut || outside) && !legacy && <p>{worldScale}</p>}
                {d.cut && !outside && (
                  <>
                    <p>{t('desk.resolution', { value: d.cut.spacing.toFixed(1) })}</p>
                    <p>{t('desk.projection')}</p>
                    <p>
                      {t('desk.root')} {d.parent?.slice(0, 16)}
                    </p>
                    {d.current?.pair && (
                      <p>
                        {t('desk.pair')} {d.current.pair.slice(0, 16)}
                      </p>
                    )}
                    <p>
                      {t('desk.snapshot')} {d.current?.digest.slice(0, 16)}
                    </p>
                    {d.current?.strict_verified === false && <p>{t('desk.warning')}</p>}
                  </>
                )}
                {layerSource}
              </>
            )}
            {d.editing && (
              <>
                <fieldset disabled={locked} className="rd-fields">
                  <button className="atlas-tool-button" onClick={() => update(d.original)}>
                    {t('desk.original')}
                  </button>
                  <button
                    className="atlas-tool-button"
                    onClick={() =>
                      update({
                        ...d.view,
                        spanKm: Math.min(max, d.view.spanKm * 0.68),
                        spanKmY: Math.min(max, (d.view.spanKmY ?? d.view.spanKm) * 0.68),
                      })
                    }
                  >
                    {t('desk.fit')}
                  </button>
                  <NumberField
                    label={t('desk.width')}
                    min={0.1}
                    max={max}
                    value={width}
                    change={(w) => changeSize(w, ratio ? (height * w) / width : height)}
                  />
                  <NumberField
                    label={t('desk.height')}
                    min={0.1}
                    max={max}
                    value={height}
                    change={(h) => changeSize(ratio ? (width * h) / height : width, h)}
                  />
                  <NumberField
                    label={t('desk.lat')}
                    min={-90}
                    max={90}
                    value={selection.lat}
                    change={(lat) => update({ ...selection, lat })}
                  />
                  <NumberField
                    label={t('desk.lon')}
                    min={-180}
                    max={180}
                    value={selection.lon}
                    change={(lon) => update({ ...selection, lon })}
                  />
                  <label>
                    <input type="checkbox" checked={ratio} onChange={() => lock(!ratio)} /> {t('desk.lock')}
                  </label>
                </fieldset>
                {d.cut && panel !== 'refine' && (
                  <p>
                    {t('desk.reuse')} · {d.quality}
                  </p>
                )}
                {panel === 'export' && (
                  <>
                    {d.cut && (
                      <p>
                        {t('desk.carto')} {d.quality}
                      </p>
                    )}
                    {exporter}
                  </>
                )}
              </>
            )}
            <div hidden={panel !== 'refine'} className="space-y-3">
              {jointTools}
              <details className="rd-advanced" open={!d.parent || isStaticMode()}>
                <summary data-tutorial-anchor="regionAdvanced">{t('joint.advanced')}</summary>
                <p>{t('desk.compute')}</p>
                {repositoryControls}
                {regionTools}
              </details>
            </div>
          </div>
          {panel === 'source' && d.pick && (
            <button type="button" className="atlas-tool-button rd-open" onClick={() => d.activate(d.pick)}>
              {t('desk.open')}
            </button>
          )}
        </aside>
        {!clean && repoOverlay && (
          <div className="absolute inset-y-2 right-2 z-[600] w-96 max-w-[95%] overflow-auto rounded-xl bg-space-panel p-3 shadow-xl">
            {repoOverlay}
          </div>
        )}
      </div>
      {clean && <CleanModeExitButton onExit={() => setClean(false)} />}
    </div>
  )
}
