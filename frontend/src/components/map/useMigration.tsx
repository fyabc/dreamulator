import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { MapTemperatureTrialSession } from '../../viewers/map/useTemperatureTrialPreview'
import type { PlanetViewState } from '../../viewers/map/usePlanetViewState'
import useCellIdMap from '../../viewers/map/useCellIdMap'
import type { SettlementDocument } from '../../api/settlements'
import { candidates, initialScenario, land, migrationGraph, type MigrationResult, type Scenario } from '../../viewers/map/migration'
import { letters, migrationField, palette, type MigrationScene } from '../../viewers/map/migrationDisplay'

const defaults = { ...initialScenario, stageCount: initialScenario.stages.length }

export function useMigrationSettings() {
  const [search] = useSearchParams()
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const [enabled, enable] = useState(() => search.get('migration') === '1')
  const [settings, set] = useState(defaults)
  const [target, aim] = useState<number | null>(null)
  const [time] = useState(() => ({ value: 12000 }))
  return useMemo(() => ({ host, setHost, enabled, enable, settings, set, target, aim, time }), [host, enabled, settings, target, time])
}

export const MigrationSession = createContext<ReturnType<typeof useMigrationSettings> | null>(null)

function useResult(input: { cells: PlanetViewState['voronoiCells']; radius: number; level: number; scenario: Scenario } | null) {
  const [answer, setAnswer] = useState<{ input: typeof input; result?: MigrationResult; area?: Float64Array }>()
  useEffect(() => {
    if (!input) { setAnswer(undefined); return }
    const worker = new Worker(new URL('../../viewers/map/migration.worker.ts', import.meta.url), { type: 'module' })
    const graph = migrationGraph(input.cells, input.radius, input.level)
    const { area } = graph
    worker.onmessage = ({ data }: MessageEvent<MigrationResult>) => {
      setAnswer({ input, result: data, area })
      worker.terminate()
    }
    worker.onerror = () => { setAnswer({ input }); worker.terminate() }
    worker.postMessage({ graph, scenario: input.scenario }, Object.values(graph).flatMap(a => typeof a === 'number' || a === area ? [] : [a.buffer]))
    return () => worker.terminate()
  }, [input])
  return input && input === answer?.input ? answer : undefined
}

type Pick = MigrationScene['picking']

export function useMigration(vs: PlanetViewState, doc: SettlementDocument | null,
  regionPicking: boolean, trial: MapTemperatureTrialSession) {
  const { t } = useTranslation('map')
  const { host, enabled, enable, settings, set, target, aim, time } = useContext(MigrationSession)!
  const { voronoiCells: cells, meshTextureSize: { width, height }, cleanMode } = vs
  const radius = vs.planetRadiusM / 1000, level = vs.meta?.sea_level_m ?? 0
  const [picking, pick] = useState<Pick>(null)
  const [notice, warn] = useState(false)
  const preview = !!trial.ebm || !!trial.epsDemo
  const suspended = regionPicking || preview || (trial.climateLabOpen && !host)
  // Native cube layers can skip the ID raster. The migration overlay and
  // origin picker need it independently of the base layer and ocean currents.
  const active = enabled && !suspended && !!vs.cvtMesh
  const migrationIds = useCellIdMap({
    cvtMesh: active && !vs.cellIdMap ? vs.cvtMesh : null, width, height,
  })
  const ids = vs.cellIdMap ?? migrationIds
  const seeds = useMemo(() => active ? candidates(cells, level, doc?.settlements ?? []) : [], [active, cells, level, doc])
  const input = useMemo(() => {
    if (!active || !seeds.length) return null
    const custom = settings.origins.filter(s => cells[s.id] && land(cells[s.id], level))
    const origins = custom.length ? custom : [{ id: seeds[0], year: 0 }]
    const stages = settings.stages.slice(0, settings.stageCount)
    return { cells, level, radius, scenario: { ...settings, origins, stages } }
  }, [active, seeds, settings, cells, level, radius])
  const answer = useResult(input)
  const result = answer?.result
  const field = useMemo(() => ids && answer?.area && result
    ? migrationField(ids, width, height, answer.area, result) : undefined, [ids, width, height, answer, result])
  useEffect(() => () => field?.dispose(), [field])
  const end = result ? Math.max(1000, Math.ceil(result.year[result.order[result.order.length - 1]] / 1000) * 1000) : 0
  useEffect(() => { if (end) time.value = Math.min(time.value, end) }, [time, end])
  useEffect(() => { if (!active || cleanMode) { pick(null); warn(false) } }, [active, cleanMode])
  const cancel = useCallback(() => { pick(null); warn(false) }, [])
  const scene = useMemo<MigrationScene | undefined>(() => input && result && field ? {
    cells, scenario: input.scenario, result, field, time, end, target: target != null && cells[target] ? target : null,
    picking, notice, cancel, clean: cleanMode,
  } : undefined, [input, result, field, cells, time, end, target, picking, notice, cancel, cleanMode])
  const origins = input?.scenario.origins ?? []
  const change = (patch: Partial<typeof defaults>) => { cancel(); set({ ...settings, ...patch }) }
  const start = (mode: Pick) => {
    warn(false)
    pick(mode)
    if (window.matchMedia('(max-width: 767px)').matches) trial.closeClimateLab()
  }
  const point = picking && scene && ids ? (lon: number, lat: number) => {
    const x = Math.round((lon + 180) / 360 * (width - 1))
    const y = Math.round((90 - lat) / 180 * (height - 1))
    const id = ids[y * width + x]
    if (!cells[id] || !land(cells[id], level) || (picking === 'origin' && origins.some(s => s.id === id))) {
      warn(true)
      return
    }
    if (picking === 'target') { aim(id); cancel() }
    else change({ origins: [...(picking === 'origin' ? origins : []), { id, year: 0 }] })
  } : undefined

  const recommended = origins.every((s, i) => !s.year && seeds[i] === s.id)
  if (!host || !trial.climateLabOpen) return { scene, point, panel: null }
  const button = 'atlas-tool-button atlas-lab-button text-xs disabled:opacity-40'
  const fieldStyle = 'rounded border border-space-border bg-space-bg px-2 py-1.5 text-xs text-gray-100 focus:border-neon-cyan'
  const year = (value: number, label: string, update: (v: number) => void) =>
    <input type="number" aria-label={label} min={0} max={100000} step={1}
      className={fieldStyle + ' w-24 text-right tabular-nums'} defaultValue={value} key={value}
      onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur() }}
      onBlur={e => {
        const v = Math.min(100000, Math.max(0, Math.round(e.currentTarget.valueAsNumber || 0)))
        e.currentTarget.value = String(v)
        if (v !== value) update(v)
      }} />
  const unavailable = preview || regionPicking || !vs.cvtMesh
  const panel = createPortal(<div data-migration="" className="space-y-3 text-xs text-gray-300"
    onKeyDown={e => {
      if (e.key === 'Escape') {
        if (picking) cancel()
        else trial.closeClimateLab()
      }
    }}>
    <div className="flex items-center justify-between gap-2">
      <h3 className="text-sm font-semibold text-gray-100">{t('migration.title')}</h3>
      <button type="button" className={button + (enabled ? '' : ' text-neon-cyan')} disabled={!enabled && unavailable}
        onClick={() => { cancel(); enable(!enabled) }}>
        {t(enabled ? 'migration.stop' : 'migration.run')}
      </button>
    </div>
    <p className="leading-5">{t('migration.note')}</p>
    {unavailable ? <div className="space-y-2">
      <p role="status" className="text-amber-200">{t(preview ? 'migration.preview' : regionPicking
        ? 'migration.region' : 'migration.needsMesh')}</p>
      {preview && <button className={button} onClick={() => trial.results.select('base')}>{t('migration.base')}</button>}
    </div> : enabled && !scene && <div role="status">{t(answer && !result ? 'migration.failed' : active && !seeds.length
      ? 'migration.noLand' : 'migration.busy')}</div>}
    {input && <>
      <section className="space-y-2 border-t border-space-border pt-3">
        <label className="flex items-center justify-between gap-2 font-medium text-gray-100">
          {t('migration.auto')}
          <select className={fieldStyle} value={recommended ? origins.length : 0}
            onChange={e => change({ origins: seeds.slice(0, +e.target.value).map(id => ({ id, year: 0 })) })}>
            {!recommended && <option value="0" disabled>{t('migration.custom')}</option>}
            {seeds.map((id, i) => <option key={id} value={i+1}>{i+1}</option>)}
          </select>
        </label>
        <p className="text-gray-400">{t('migration.start')}</p>
        {origins.map(({ id, year: value }, i) => <div key={id} className="flex items-center gap-2">
          <span className="flex-1 font-medium tabular-nums" style={{ color: palette[i] }}>{letters[i]} · {id}</span>
          {year(value, letters[i] + ' · ' + t('migration.start'), v => change({
            origins: origins.map(s => s.id === id ? { id, year: v } : s),
          }))}
          {origins.length > 1 && <button className="px-1.5 py-1 text-base text-gray-400 hover:text-white"
            aria-label={t('migration.remove') + letters[i]}
            onClick={() => change({ origins: origins.filter(s => s.id !== id) })}>×</button>}
        </div>)}
        <div className="flex flex-wrap gap-1.5">
          <button className={button} disabled={!scene} onClick={() => start('replace')}>{t('migration.replace')}</button>
          <button className={button} disabled={!scene || origins.length >= 5} onClick={() => start('origin')}>{t('migration.add')}</button>
          <button className={button} disabled={!scene} onClick={() => start('target')}>{t('migration.route')}</button>
          {target != null && <button className={button} onClick={() => aim(null)}>{t('migration.clear')}</button>}
        </div>
      </section>
      <section className="space-y-3 border-t border-space-border pt-3">
        <label className="flex flex-wrap items-center justify-between gap-1">{t('migration.speed')}
          <select className={fieldStyle} value={settings.speedKmYr} onChange={e => change({ speedKmYr: +e.target.value })}>
            {[0.5, 1, 2, 5].map(v => <option key={v}>{v}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-teal-400" checked={settings.environment}
            onChange={e => change({ environment: e.target.checked })} />{t('migration.env')}
        </label>
        {settings.environment && result && (result.missingClimate > 0 || result.missingNpp > 0) &&
          <p className="text-amber-300">{t('migration.missing', { climate: result.missingClimate, npp: result.missingNpp })}</p>}
      </section>
      <section className="space-y-2 border-t border-space-border pt-3">
        <label className="flex gap-1 items-center justify-between">{t('migration.sea')}
          <select className={fieldStyle} value={settings.stageCount} onChange={e => change({ stageCount: +e.target.value })}>
            <option value={0}>{t('migration.land')}</option>
            <option value={1}>{t('migration.near')}</option>
            <option value={2}>{t('migration.both')}</option>
          </select>
        </label>
        {settings.stages.slice(0, settings.stageCount).map((s, i) => <label className="flex items-center justify-between" key={s.rangeKm}>
          {s.rangeKm} km
          {year(s.year, s.rangeKm + ' km', v => change({ stages: settings.stages.map((a, k) => k === i ? { ...a, year: v } : a) }))}
        </label>)}
      </section>
      <button className={button} onClick={() => { cancel(); set({ ...defaults }); aim(null); time.value = 12000 }}>
        {t('migration.reset')}
      </button>
    </>}
    <p className="border-t border-space-border pt-2 leading-5 text-gray-400">{t('migration.temporary')}</p>
  </div>, host)
  return { scene, point, panel }
}
