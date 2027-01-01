import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { findSettlements, settlementUrlKey } from '../../api/settlements'
import { projectIds, projectsKey } from '../../projects/projectStore'
import {
  candidates, catalog, comparison, difference, distance, linkChange, linkedElsewhere, mapLocation,
  type Catalog, type Comparison, type Decision, type Place,
} from '../../projects/settlementLinks'
import './referenceReview.css'

const label = (p: Place) => p.name || settlementUrlKey(p.id)
const coordinates = (p: Place) => p.lat.toFixed(3) + '°, ' + p.lon.toFixed(3) + '°'
const count = (n: number) => n.toLocaleString()

async function loadCatalog(world: string, branch: string | null) {
  const data = await api.getSettlements(world, branch)
  if (!data?.settlements.length) throw new Error('empty')
  const meta = await api.getMapMeta(world, data.planet.id, branch)
  if (meta.planet_id !== data.planet.id || !meta.radius_km) throw new Error('invalid')
  return catalog(world, branch, data, meta.radius_km)
}

async function compare(source: string, branch: string | null, world: string) {
  const from = await loadCatalog(source, branch)
  const to = await loadCatalog(world, null)
  return comparison(from, to, await api.settingFiles(world))
}

function Distribution({ data, place, heading }: { data: Catalog; place?: Place; heading: string }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'refs' })
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const context = ref.current?.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, 800, 400)
    context.fillStyle = '#74dfcc99'
    for (const p of data.places) {
      const r = p.tier === 'metropolis' ? 4 : 2.1
      context.fillRect((p.lon + 180) * 800 / 360 - r / 2, (90 - p.lat) * 400 / 180 - r / 2, r, r)
    }
  }, [data])
  return <section>
    <h3>{heading} · {data.scope.world}</h3>
    <div className="ref-map">
      <canvas width={800} height={400} ref={ref} aria-label={t('distribution')} />
      {place && <i style={{ left: (place.lon + 180) / 3.6 + '%', top: (90 - place.lat) / 1.8 + '%' }} />}
    </div>
    <p>{t('stats', { n: count(data.places.length), pop: count(data.population) })}</p>
    {place ? <Link to={mapLocation(data.scope, place.id)} target="_blank" rel="noopener">
      {label(place)} ↗ <span>{coordinates(place)}</span>
    </Link> : <p>{t('noSelection')}</p>}
  </section>
}

function PairReview({ pair, saving, save, message }: {
  pair: Comparison; saving: boolean; save: (decision: Decision) => void; message: string
}) {
  const { t } = useTranslation('worlds', { keyPrefix: 'refs' })
  const { from, to, priority, changed, decisions, revision } = pair
  const [filter, setFilter] = useState(priority.length ? 'priority' : changed.length ? 'changed' : 'all')
  const [search, setSearch] = useState('')
  const [target, setTarget] = useState('')
  const [selected, select] = useState('')
  const [choice, choose] = useState<string | null | undefined>()
  const [noticeFor, setNoticeFor] = useState('')
  const [offset, setOffset] = useState(0)
  const reviewed = useMemo(() => from.places.filter(p => decisions.has(p.id) || pair.outdated.has(p.id)), [from, decisions, pair.outdated])
  const groups = { priority, changed, all: from.places, reviewed }
  const records = groups[filter as keyof typeof groups]
  const results = useMemo(() => search.trim() ? findSettlements(records, search, records.length) : records, [records, search])
  const options = results.slice(offset, offset + 20)
  const old = options.find(p => p.id === selected) ?? options[0]
  const current = old && decisions.get(old.id)
  const matches = useMemo(() => old ? candidates(old, to, target) : [], [old, to, target])
  const destId = choice === undefined && !target.trim() ? current : choice
  const dest = destId && to.byId.get(destId)
  const paths = old && pair.refs.get(old.id)
  const conflict = !!dest && !!old && linkedElsewhere(pair, old.id, dest.id)
  const notePath = (path: string) => '/worlds/' + encodeURIComponent(to.scope.world) + '/notes?' + new URLSearchParams({ doc: path })
  function reset(id = '', start = 0) {
    setOffset(start)
    select(id)
    choose(undefined)
    setTarget('')
    setNoticeFor('')
  }
  const displayed = !target.trim() && dest && !matches.includes(dest) ? [dest, ...matches] : matches
  return <>
    <div className="ref-maps">
      <Distribution data={from} place={old} heading={t('before')} />
      <Distribution data={to} place={dest || undefined} heading={t('after')} />
    </div>
    {pair.missing.length > 0 && <details className="text-amber-200">
      <summary>{t('missingDocs', { n: pair.missing.length })}</summary>
      {pair.missing.map(id => <p key={id}>{id} · {[...pair.refs.get(id)!].join(', ')}</p>)}
    </details>}
    <div className="ref-columns">
      <section>
        <h3>{t('sourcePlace')}</h3>
        <div className="ref-filters">{Object.entries(groups).map(([key, list]) =>
          <button key={key} aria-pressed={filter === key} disabled={saving} onClick={() => {
            setFilter(key); setSearch(''); reset()
          }}>{t(key)} {count(list.length)}</button>)}</div>
        <input type="search" aria-label={t('sourcePlace')} placeholder={t('search')} value={search} disabled={saving}
          onChange={e => { setSearch(e.target.value); reset() }} />
        <div className="ref-list" key={filter + offset + search}>
          {!options.length && <p>{t('none')}</p>}
          {options.map(p => <button key={p.id} aria-pressed={p === old} disabled={saving} onClick={() => reset(p.id, offset)}>
            <strong>{label(p)}</strong>
            <small>{decisions.has(p.id) ? t(decisions.get(p.id) ? 'matched' : 'kept') :
              pair.outdated.has(p.id) ? t('review') : t(difference(p, to))}</small>
            <span>{settlementUrlKey(p.id)} · {t('people', { n: count(p.population) })}</span>
          </button>)}
        </div>
        {results.length > 20 && <div className="ref-pager">
          <button aria-label={t('prev')} disabled={!offset || saving} onClick={() => reset('', offset - 20)}>‹</button>
          {offset + 1}–{offset + options.length} / {count(results.length)}
          <button aria-label={t('next')} disabled={offset + 20 >= results.length || saving}
            onClick={() => reset('', offset + 20)}>›</button>
        </div>}
        {paths && <p>{t('citations')} · {[...paths].map(path =>
          <Link key={path} target="_blank" rel="noopener" to={notePath(path)}>{path}</Link>)}</p>}
      </section>
      <section>
        <h3>{t('candidate')}</h3>
        <p>{t('criteria')}</p>
        <input type="search" aria-label={t('candidate')} placeholder={t('search')} value={target}
          onChange={e => { setTarget(e.target.value); choose(undefined) }} disabled={saving || !old} />
        <div className="ref-list" key={old?.id + target}>
          {old && displayed.map(p => <button key={p.id} aria-pressed={p === dest} disabled={saving}
            onClick={() => choose(p.id)}>
            <strong>{label(p)}</strong>
            <small>{t(p.id === old.id ? 'sameId' : p.name && p.name === old.name ? 'sameName' : 'distance')}
              {' · '}{distance(old, p, to).toFixed(1)} km</small>
            <span>{settlementUrlKey(p.id)} · {coordinates(p)} · {t('people', { n: count(p.population) })}</span>
          </button>)}
          {!matches.length && <p>{t('none')}</p>}
        </div>
        {old && <button className="ref-skip" aria-pressed={destId === null} disabled={saving}
          onClick={() => choose(null)}>{t('skip')}</button>}
      </section>
    </div>
    <footer>
      {conflict && <div role="alert" className="text-amber-200">{t('conflict')}</div>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>{old && label(old)} {old && (dest ? ' ↔ ' + label(dest) : destId === null ? ' · ' + t('kept') : '')}</strong>
        <button className="atlas-primary disabled:opacity-50" disabled={!old || conflict || saving || choice === undefined || choice === current}
          onClick={() => { if (choice !== undefined) { setNoticeFor(old.id); save({ from: old.id, to: choice, revision }) } }}>
          {t(saving ? 'saving' : choice === null ? 'confirmSkip' : 'confirm')}
        </button>
      </div>
      {old && noticeFor === old.id && message && <div role="status" className="text-amber-100">{message}</div>}
      <p>{t('explain')} {pair.log && <Link target="_blank" rel="noopener" to={notePath(pair.path)}>{t('log')} ↗</Link>}</p>
    </footer>
  </>
}

function Review({ world, source, branch }: { world: string; source: string; branch: string | null }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'refs' })
  const client = useQueryClient()
  const key = ['reference-review', world, source, branch]
  const query = useQuery({ queryKey: key, queryFn: () => compare(source, branch, world),
    gcTime: 0, staleTime: Infinity, retry: false })
  const save = useMutation({
    mutationFn: async (decision: Decision) => {
      const latest = await compare(source, branch, world)
      if (query.data?.log !== latest.log) throw new Error('stale')
      const title = t('title') + ' · ' + [source, branch, world].filter(Boolean).join(' · ')
      const edit = linkChange(latest, decision, title, t('skip'))
      await api.saveSettingFile(world, edit)
      return edit.source
    },
    onSuccess: (log, decision) => {
      client.setQueryData<Comparison>(key, current => {
        if (!current) return current
        const decisions = new Map(current.decisions).set(decision.from, decision.to)
        const outdated = new Set(current.outdated)
        outdated.delete(decision.from)
        return { ...current, decisions, outdated, log }
      })
      void client.invalidateQueries({ queryKey: ['setting-files', world] })
      void client.invalidateQueries({ queryKey: projectsKey })
    },
  })
  if (query.isPending) return <p role="status">{t('loading')}</p>
  if (query.isError) return <p role="alert" className="text-amber-200">{t(query.error.message === 'planet' ? 'planet' : 'unavailable')}</p>
  return <PairReview pair={query.data} saving={save.isPending} save={save.mutate}
    message={save.isSuccess ? t('saved') : save.isError ? t('failed') : ''} />
}

export default function ReferenceReview({ world, close }: { world: string; close: () => void }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'refs' })
  const ref = useRef<HTMLDialogElement>(null)
  const [source, setSource] = useState('')
  const [branch, setBranch] = useState('')
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  const worlds = useQuery({ queryKey: ['reference-sources', world], gcTime: 0,
    queryFn: async () => (await (isStaticMode() ? projectIds() : api.listWorlds())).filter(id => id !== world).sort(),
  })
  const branches = useQuery({ queryKey: ['branches', source], enabled: !!source,
    queryFn: () => api.listBranches(source), retry: false })
  return <dialog className="ref-review" ref={ref} onCancel={close} aria-labelledby="ref-title">
    <header className="flex items-center justify-between gap-3">
      <div><span className="text-neon-cyan">{world}</span><h2 id="ref-title">{t('title')}</h2></div>
      <button className="atlas-tool-button" onClick={close}>{t('close')}</button>
    </header>
    <p>{t('guide')}</p>
    <div className="ref-select">
      <label>{t('source')}
        <select value={source} onChange={e => { setBranch(''); setSource(e.target.value) }}>
          <option value="">{t('select')}</option>
          {worlds.data?.map(id => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      {!!branches.data?.length && <label>{t('branch')}
        <select value={branch} onChange={e => setBranch(e.target.value)}>
          <option value="">{t('base')}</option>
          {branches.data.map(b => <option key={b.name} value={b.name}>{b.name}</option>)}
        </select>
      </label>}
    </div>
    {worlds.data?.length === 0 && <p>{t('empty')}</p>}
    {(worlds.isError || branches.isError) && <p role="alert">{t('unavailable')}</p>}
    {source && branches.isSuccess && <Review key={JSON.stringify([source, branch])} world={world} source={source} branch={branch || null} />}
  </dialog>
}
