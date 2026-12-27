/** SkyViewerPage — the observer's-sky view (`/worlds/:worldName/sky/:bodyId?`),
 *  The sky fills the viewport. Observation status stays visible; controls
 *  appear on pointer activity and fade when idle. State lives
 *  in URL search params (?from=&lat=&lon=&at=&branch=&mode=&look=&fov=&grids=&panels=,
 *  replace writes); the instant commits on gesture end, look/fov the same.
 */

import { Suspense, useEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { useQuery } from '@tanstack/react-query'

import { api } from '../api/client'
import AtlasIcon from '../components/AtlasIcon'
import { CleanModeButton, CleanModeExitButton } from '../components/map/CleanModeControls'
import SkyLoading from '../viewers/sky/SkyLoading'
import { WorldViewNotice } from '../components/world/WorldViewNotice'
import { useWorldSystemCatalog } from '../components/world/useWorldSystemCatalog'
import { useCelestialName } from '../i18n/celestialNames'
import SkyChart from '../viewers/sky/SkyChart'
import SkyInspector from '../viewers/sky/SkyInspector'
import SkyObjectInspector from '../viewers/sky/SkyObjectInspector'
import SkyPanChart from '../viewers/sky/SkyPanChart'
import SkyRiseSetTable from '../viewers/sky/SkyRiseSetTable'
import SkyTimeControl from '../viewers/sky/SkyTimeControl'
import { epochOffset } from '../viewers/sky/timeFormat'
import SkyBelowHorizonList from '../viewers/sky/SkyBelowHorizonList'
import { SkyDisplayDialog, SkyObserverDialog, type SkyPanel } from '../viewers/sky/SkyDialogs'
import { observerCandidates } from '../viewers/sky/observer'
import { clampLook, type LookDirection } from '../viewers/sky/panProjector'
import type { GridToggles } from '../viewers/sky/skyGrids'
import type { SkyCatalog } from '../viewers/sky/types'
import { useElementSize } from '../viewers/sky/useElementSize'
import { useIdleChrome } from '../viewers/sky/useIdleChrome'
import { useSkyData } from '../viewers/sky/useSkyData'
import { useSkyTime } from '../viewers/sky/useSkyTime'

function numberParam(params: URLSearchParams, key: string, fallback: number): number {
  const raw = params.get(key)
  if (raw === null) return fallback
  const value = Number(raw)
  return Number.isFinite(value) ? value : fallback
}

const DEFAULT_LOOK: LookDirection = { azDeg: 0, altDeg: 50, fovDeg: 110 }
const iconButton = 'inline-flex shrink-0 items-center justify-center rounded-lg text-slate-300 hover:bg-space-surface hover:text-white'
const panelShell = 'min-h-0 overflow-y-auto overscroll-contain rounded-lg border border-space-border bg-space-panel/95 p-3'

function lookFromParams(params: URLSearchParams): LookDirection {
  const raw = params.get('look')
  const parts = raw?.split(',').map(Number) ?? []
  return clampLook({
    azDeg: Number.isFinite(parts[0]) ? parts[0] : DEFAULT_LOOK.azDeg,
    altDeg: Number.isFinite(parts[1]) ? parts[1] : DEFAULT_LOOK.altDeg,
    fovDeg: numberParam(params, 'fov', DEFAULT_LOOK.fovDeg),
  })
}

function csvParam(params: URLSearchParams, key: string): Set<string> {
  const raw = params.get(key)
  return new Set(raw ? raw.split(',').filter(Boolean) : [])
}

export default function SkyViewerPage() {
  const { worldName, bodyId: targetId } = useParams()
  const { t } = useTranslation('sky')
  const celestialName = useCelestialName(worldName)
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  /** Selected universe-setting object (authored star / DSO) — a namespace
   *  disjoint from body ids; the two selections are mutually exclusive. */
  const bgId = searchParams.get('bg') === '0' ? null : searchParams.get('bg')
  const [dialog, setDialog] = useState<'none' | 'observer' | 'display'>('none')
  const [controlsHidden, setControlsHidden] = useState(false)
  const [controlsHovered, setControlsHovered] = useState(false)
  const [controlsFocused, setControlsFocused] = useState(false)
  const dialogTrigger = useRef<HTMLButtonElement | null>(null)

  const branch = searchParams.get('branch')
  const lat = numberParam(searchParams, 'lat', 0)
  const lon = numberParam(searchParams, 'lon', 0)
  const mode: 'pan' | 'disc' = searchParams.get('mode') === 'disc' ? 'disc' : 'pan'
  const [look, setLookState] = useState<LookDirection>(() => lookFromParams(searchParams))
  // Without an explicit ?look=, the first result chooses the azimuth of the
  // brightest suitable body while keeping the horizon in the default frame.
  const aimedRef = useRef(searchParams.has('look'))
  const setLook = (next: LookDirection) => {
    aimedRef.current = true
    setLookState(next)
  }
  const grids: GridToggles = useMemo(
    () => ({
      altAz: csvParam(searchParams, 'grids').has('alt'),
      equatorial: csvParam(searchParams, 'grids').has('eq'),
      ecliptic: csvParam(searchParams, 'grids').has('ecl'),
    }),
    [searchParams],
  )
  // One right-side panel at a time (radio behaviour); the param keeps the
  // first token so legacy CSV links still resolve.
  const activePanel: SkyPanel | null = useMemo(() => {
    const raw = searchParams.get('panels')?.split(',').filter(Boolean)[0]
    return raw === 'below' || raw === 'almanac' ? raw : null
  }, [searchParams])

  const system = useWorldSystemCatalog(worldName, branch)
  const catalog: SkyCatalog | undefined = system.catalog
  const referenceEpoch = catalog?.reference_epoch
  const hasAstronomy = Boolean(worldName && catalog && !system.loading && !system.unbuilt)

  // The universe setting is static per (world, branch): fetch once, rotate
  // client-side — look-around stays fetch-free.
  const backgroundQuery = useQuery({
    queryKey: ['sky-background', worldName, branch],
    queryFn: () => api.getSkyBackground(worldName!, branch),
    enabled: hasAstronomy,
    retry: false,
    staleTime: Infinity,
  })
  const background = backgroundQuery.data ?? null
  const backgroundOn = searchParams.get('bg') !== '0'

  // The civilization layer's star lore (asterism figures + culture star
  // names), joined against the background catalogue by id client-side.  A
  // world without cultures has no culture document (API and static both
  // return null here); the toggle and the layer simply stay hidden.
  const cultureQuery = useQuery({
    queryKey: ['sky-culture', worldName, branch],
    queryFn: () => api.getSkyCulture(worldName!, branch),
    enabled: hasAstronomy,
    retry: false,
    staleTime: Infinity,
  })
  const culture = cultureQuery.data ?? null
  const hasCulture = (culture?.cultures.length ?? 0) > 0
  const cultureOn = searchParams.get('cul') !== '0'

  const observerId = useMemo(() => {
    if (!hasAstronomy) return null
    const from = searchParams.get('from')
    if (from) return from
    const target = catalog?.target_body_id
    return typeof target === 'string' ? target : null
  }, [searchParams, catalog, hasAstronomy])

  // Some links point at the observer itself. It has no position in its own sky.
  const bodyId = observerId && targetId !== observerId ? targetId : undefined
  const time = useSkyTime()
  const data = useSkyData({
    worldName: worldName ?? '',
    observerId,
    branch,
    lat,
    lon,
    atCommitted: time.atCommitted,
    atLive: time.atLive,
    interacting: time.interacting,
  })

  const solarDay = data.display?.solar_day_days ?? null
  time.setSolarDay(solarDay)
  const { ref: skyRef, size } = useElementSize<HTMLDivElement>()
  const error = system.loading || system.unbuilt ? null : system.error ?? data.error
  const { visible: chromeVisible, poke: revealChrome } = useIdleChrome(
    (!data.display && !error) || dialog !== 'none' || controlsHovered || controlsFocused,
  )
  const controlsVisible = !controlsHidden && chromeVisible

  useEffect(() => {
    if (!controlsHidden) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setControlsHidden(false)
        revealChrome()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [controlsHidden, revealChrome])

  // First-result aim (see aimedRef comment above).  Horizon-grazing winners
  // (a star rising at +1° is the brightest thing but makes an empty view)
  // yield to the brightest body at a comfortable altitude.
  useEffect(() => {
    if (aimedRef.current || !data.display) return
    aimedRef.current = true
    const above = [...data.display.targets]
      .filter((row) => row.altitude_deg > 0)
      .sort((a, b) => a.apparent_magnitude - b.apparent_magnitude)
    const brightest = above.find((row) => row.altitude_deg >= 10) ?? above[0]
    if (brightest) {
      setLookState((current) => clampLook({ ...current, azDeg: brightest.azimuth_deg }))
    }
  }, [data.display])

  const setParam = (key: string, value: string | null) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        if (value === null || value === '') next.delete(key)
        else next.set(key, value)
        return next
      },
      { replace: true },
    )
  }

  const observerOptions = useMemo(
    () => catalog ? observerCandidates(catalog).map((option) => ({
      ...option, name: celestialName(option.id, option.name),
    })) : [],
    [catalog, celestialName],
  )

  const selectBody = (id: string) => {
    const next = new URLSearchParams(searchParams)
    next.delete('bg')
    navigate({ pathname: `/worlds/${encodeURIComponent(worldName ?? '')}/sky/${encodeURIComponent(id)}`, search: next.toString() }, { replace: true })
  }
  const deselectBody = () => {
    const next = new URLSearchParams(searchParams)
    next.delete('bg')
    navigate({ pathname: `/worlds/${encodeURIComponent(worldName ?? '')}/sky`, search: next.toString() }, { replace: true })
  }
  /** Selecting a universe-setting object clears any body selection (and vice
   *  versa via selectBody) — one info panel, two namespaces. */
  const selectBgObject = (id: string) => {
    const next = new URLSearchParams(searchParams)
    next.set('bg', id)
    navigate({ pathname: `/worlds/${encodeURIComponent(worldName ?? '')}/sky`, search: next.toString() }, { replace: true })
  }

  const commitLook = () => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.set('look', `${look.azDeg.toFixed(1)},${look.altDeg.toFixed(1)}`)
        next.set('fov', look.fovDeg.toFixed(0))
        return next
      },
      { replace: true },
    )
  }

  const setGrids = (next: GridToggles) => {
    const csv = [
      next.altAz ? 'alt' : '',
      next.equatorial ? 'eq' : '',
      next.ecliptic ? 'ecl' : '',
    ].filter(Boolean).join(',')
    setParam('grids', csv || null)
  }

  const setPanel = (panel: SkyPanel | null) => {
    setParam('panels', panel)
  }

  const display = useMemo(() => data.display && ({
    ...data.display,
    targets: data.display.targets.map((row) => ({ ...row, name: celestialName(row.body_id, row.name) })),
  }), [celestialName, data.display])
  const belowRows = useMemo(() => display?.targets.filter((row) => row.altitude_deg <= 0) ?? [], [display])

  const observerName = observerId && (
    observerOptions.find((option) => option.id === observerId)?.name ?? celestialName(observerId)
  )
  const targetName = bodyId
    ? celestialName(bodyId, data.display?.targets.find((row) => row.body_id === bodyId)?.name
      ?? catalog?.bodies?.find((body) => body.id === bodyId)?.name
      ?? catalog?.stars?.find((star) => star.id === bodyId)?.name)
    : bgId && (background?.stars.find((star) => star.id === bgId)?.name
      ?? background?.deep_sky.find((object) => object.id === bgId)?.name
      ?? culture?.cultures.flatMap((entry) => entry.asterisms).find((asterism) => asterism.id === bgId)?.name
      ?? bgId)
  const safeLook = clampLook(look)
  const helpTarget = { pathname: '/help', hash: '#sky-viewer' }

  const chromeClass = `transition-opacity duration-300 motion-reduce:transition-none ${
    controlsHidden ? 'invisible' : controlsVisible ? 'opacity-100' : 'opacity-0'
  }`
  const chromeHit = controlsVisible ? 'pointer-events-auto' : ''
  const chromeEvents = {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType === 'mouse') setControlsHovered(true)
    },
    onPointerLeave: () => setControlsHovered(false),
    onFocus: () => setControlsFocused(true),
    onBlur: (event: FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setControlsFocused(false)
    },
  }
  const closeDialog = () => {
    setDialog('none')
    dialogTrigger.current?.focus()
  }

  return (
    <Suspense fallback={<SkyLoading phase="catalog" latitude={lat} />}>
      <main
        className={`${
          controlsHidden ? 'fixed inset-0 z-50' : 'relative h-full w-full'
        } overflow-hidden bg-[#030308] text-slate-100 [&_:focus-visible]:outline [&_:focus-visible]:outline-2 [&_:focus-visible]:outline-offset-2 [&_:focus-visible]:outline-neon-cyan`}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            if (dialog !== 'none') {
              event.preventDefault()
              closeDialog()
            } else if (controlsHidden) {
              event.preventDefault()
              setControlsHidden(false)
              revealChrome()
            }
          }
        }}>
        {/* The sky, filling everything */}
        <div ref={skyRef} data-tutorial-anchor="skyChart" className="absolute inset-0"
          onPointerMove={controlsHidden ? undefined : revealChrome} onPointerDown={controlsHidden ? undefined : revealChrome}>
          {system.unbuilt && worldName ? (
            <div className="absolute inset-0 flex">
              <WorldViewNotice world={worldName} branch={branch} title={t('common:stellar.unbuilt')}
                description={t(system.browserWorld ? 'common:stellar.browserUnbuiltDetail' : 'common:stellar.unbuiltDetail')}
                action={t(system.browserWorld ? 'map:emptyMap.openOverview' : 'map:emptyMap.openBuild')} />
            </div>
          ) : error ? (
            <div className="flex h-full items-center justify-center px-8">
              <div className="max-h-[50%] min-w-0 max-w-md overflow-auto text-center text-sm text-red-200" role="alert">
                <p className="font-semibold">{t('status.error')}</p>
                <p className="mt-1 break-words">{error.message}</p>
                <button type="button" onClick={system.error ? system.retry : data.retry} className="atlas-tool-button mt-3">
                  {t('status.retry')}
                </button>
              </div>
            </div>
          ) : hasAstronomy && !observerId ? (
            <p className="grid h-full place-content-center px-6 text-center text-sm" role="status">{t('status.noObserver')}</p>
          ) : !display || (mode === 'pan' && !size) ? (
            <SkyLoading phase={system.loading ? 'catalog' : data.phase} latitude={lat} />
          ) : mode === 'pan' ? (
            <SkyPanChart
              result={display}
              catalog={catalog}
              width={size!.width}
              height={size!.height}
              look={look}
              onLookChange={setLook}
              onLookCommit={commitLook}
              grids={grids}
              background={background}
              backgroundOn={backgroundOn}
              culture={culture}
              cultureOn={cultureOn}
              selectedId={bodyId ?? null}
              hoveredId={hoveredId}
              onHover={setHoveredId}
              onSelect={selectBody}
              onBackgroundSelect={deselectBody}
              selectedBgId={bgId}
              onBgSelect={selectBgObject}
            />
          ) : (
            <div className="absolute inset-0 p-4 md:p-8">
              <SkyChart
                result={display}
                catalog={catalog}
                selectedId={bodyId ?? null}
                hoveredId={hoveredId}
                onHover={setHoveredId}
                onSelect={selectBody}
                look={look}
                grids={grids}
                background={background}
                backgroundOn={backgroundOn}
                culture={culture}
                cultureOn={cultureOn}
              />
            </div>
          )}
        </div>

        <div className="pointer-events-none absolute inset-0 grid grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] gap-2 p-3 sm:p-4">
          <header className="flex items-start justify-between gap-2 pr-12 xl:pr-20">
            <div className={`${chromeClass} flex min-w-0 items-center gap-2 rounded-xl border border-space-border bg-space-panel/95 pr-3`} {...chromeEvents}>
              <Link to={{ pathname: `/worlds/${worldName}`, search: branch ? new URLSearchParams({ branch }).toString() : '' }}
                className={`${iconButton} ${chromeHit} size-11 self-start`} aria-label={t('ui.back')} title={t('ui.back')}>
                <AtlasIcon name="back" />
              </Link>
              <div className="min-w-0 py-2 text-xs leading-relaxed">
                <h1 className="truncate text-sm font-semibold text-neon-cyan" title={observerName ?? undefined}>
                  {observerName ? t('ui.observingFrom', { observer: observerName }) : t('title.sky')}
                </h1>
                <div className="flex flex-wrap items-baseline gap-x-3 text-slate-300">
                  <span className="whitespace-nowrap tabular-nums" title={`${t('observer.lat')}, ${t('observer.lon')}`}>
                    {lat.toFixed(2)}°, {lon.toFixed(2)}°
                  </span>
                  {data.display && <span className="whitespace-nowrap tabular-nums">
                    {referenceEpoch
                      ? t('ui.instantFromEpoch', { epoch: referenceEpoch.label, offset: epochOffset(data.display.at_days) })
                      : t('ui.instant', { days: data.display.at_days.toFixed(2) })}
                  </span>}
                  {data.phase === 'events' && <span role="status" className="text-neon-cyan">{t('status.events')}</span>}
                  {targetName && <span className="min-w-0 truncate text-neon-cyan" title={targetName}>
                    {t('ui.target', { name: targetName })}
                  </span>}
                </div>
              </div>
            </div>
          </header>

          <div className="relative flex min-h-0 items-start gap-2">
            <div id="sky-controls" data-tutorial-anchor="skyControls" className={`${chromeClass} flex max-h-full min-w-0 max-w-full items-start gap-2 sm:flex-col sm:items-stretch`} {...chromeEvents}>
              <div className={`${chromeHit} flex w-fit shrink-0 flex-col items-stretch rounded-lg sm:flex-row border border-space-border bg-space-panel/95`}>
                {([
                  ['observer', 'globe', t('dialog.observer.title')],
                  ['display', 'layers', t('dialog.display.title')],
                ] as const).map(([key, icon, label]) => (
                  <button key={key} type="button" aria-label={label} title={label} aria-expanded={dialog === key} aria-controls={`sky-${key}-settings`}
                    onClick={(event) => {
                      dialogTrigger.current = event.currentTarget
                      setDialog(dialog === key ? 'none' : key)
                    }}
                    className={`${iconButton} min-h-11 min-w-11 gap-1.5 px-2.5 text-xs aria-expanded:bg-neon-cyan/10 aria-expanded:text-neon-cyan`}>
                    <AtlasIcon name={icon} className="size-4" /> <span className="hidden sm:inline">{label}</span>
                  </button>
                ))}
                <Link to={helpTarget} target="_blank" rel="noreferrer" className={`${iconButton} size-11`} aria-label={t('ui.help')} title={t('ui.help')}>
                  <AtlasIcon name="help" className="size-4" />
                </Link>
              </div>
              <div className={`${chromeHit} flex min-h-0 w-72 min-w-0 max-w-full flex-col self-stretch empty:hidden`}>
                {dialog === 'observer' && <SkyObserverDialog
                  observerOptions={observerOptions}
                  observerId={observerId}
                  onSelectObserver={(id) => setParam('from', id)}
                  lat={lat}
                  lon={lon}
                  onLat={(value) => Number.isFinite(value) && setParam('lat', String(value))}
                  onLon={(value) => Number.isFinite(value) && setParam('lon', String(value))}
                  spinSource={data.display?.spin_source ?? null}
                  solarDayDays={solarDay}
                />}
                {dialog === 'display' && <SkyDisplayDialog
                  mode={mode}
                  onMode={(value) => setParam('mode', value === 'pan' ? null : value)}
                  grids={grids}
                  onGrids={setGrids}
                  backgroundOn={backgroundOn}
                  onBackgroundOn={(on) => setParam('bg', on ? null : '0')}
                  cultureOn={cultureOn}
                  onCultureOn={(on) => setParam('cul', on ? null : '0')}
                  hasCulture={hasCulture}
                  activePanel={activePanel}
                  onSelectPanel={(panel) => {
                    setPanel(panel)
                    if (panel) closeDialog()
                  }}
                />}
              </div>
            </div>

            {display && (bodyId || bgId || activePanel) && (
              <aside data-tutorial-anchor="skyPanels" className={`${dialog === 'none' ? 'flex' : 'hidden md:flex'} absolute bottom-0 right-0 max-h-[min(65%,calc(100%-3.5rem))] min-h-0 w-full flex-col items-end gap-2 md:static md:max-h-full md:min-w-0 md:w-auto md:flex-1`} aria-label={t('dialog.display.panels')}>
                {(bodyId || bgId) && (
                  <div className={`${panelShell} ${activePanel ? 'hidden md:block' : ''} pointer-events-auto relative w-64 max-w-full`}>
                    <button type="button" onClick={deselectBody} className={`${iconButton} absolute right-1 top-1 size-9`}
                      aria-label={t('ui.closeTarget')} title={t('ui.closeTarget')}>
                      <AtlasIcon name="close" className="size-4" />
                    </button>
                    {bodyId ? <SkyInspector result={display} selectedId={bodyId} /> : (
                      <SkyObjectInspector background={background ?? undefined} cultures={culture} selectedId={bgId} />
                    )}
                  </div>
                )}
                {activePanel && (
                  <div className={`${panelShell} pointer-events-auto w-full max-w-xl`}>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <h2 className="text-xs font-semibold text-neon-cyan">{t(`panels.${activePanel}`)}</h2>
                      <button type="button" onClick={() => setPanel(null)} className={`${iconButton} size-9`}
                        aria-label={t('ui.closePanel')} title={t('ui.closePanel')}>
                        <AtlasIcon name="close" className="size-4" />
                      </button>
                    </div>
                    {activePanel === 'almanac' ? (
                      <SkyRiseSetTable result={display} selectedId={bodyId ?? null} onSelect={selectBody} />
                    ) : <SkyBelowHorizonList rows={belowRows} selectedId={bodyId ?? null} />}
                  </div>
                )}
              </aside>
            )}
          </div>

          <div hidden={!display} id="sky-time-controls" data-tutorial-anchor="skyTime" className={`${chromeClass} ${chromeHit} mx-auto w-full max-w-[880px] rounded-xl border border-space-border bg-space-panel/95 px-3 py-2 sm:px-4`} {...chromeEvents}>
            {mode === 'pan' && <div className="mb-1.5 flex flex-wrap justify-between gap-x-4 border-b border-space-border pb-1.5 text-xs text-slate-400">
              <span className="tabular-nums">
                {t('chart.azimuth')} {safeLook.azDeg.toFixed(0)}° · {t('chart.altitude')}{' '}
                {safeLook.altDeg >= 0 ? '+' : ''}{safeLook.altDeg.toFixed(0)}° · {t('pan.fov')} {safeLook.fovDeg.toFixed(0)}°
              </span>
              <span className="hidden sm:inline">{t('pan.hint')}</span>
            </div>}
            <SkyTimeControl time={time} solarDayDays={solarDay} referenceEpoch={referenceEpoch} />
          </div>
        </div>

        {!controlsHidden ? (
          <div className="pointer-events-auto absolute right-3 top-3 z-20 sm:right-4 sm:top-4 max-sm:[&>button]:size-11 max-sm:[&>button]:justify-center">
            <CleanModeButton
              onEnter={() => {
                setControlsHidden(true)
                setControlsHovered(false)
                setDialog('none')
              }}
            />
          </div>
        ) : (
          <CleanModeExitButton
            onExit={() => {
              setControlsHidden(false)
              revealChrome()
            }}
          />
        )}

      </main>
    </Suspense>
  )
}
