import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { worldMapPath } from '../../projects/worldRoutes'
import { settlementUrlKey } from '../../api/settlements'
import { compareParam, sitePoint, validCard, wetSeason, type Discovery, type DiscoveryCard } from '../../viewers/map/comparison'
import RainChart from '../map/RainChart'
import AtlasIcon from '../AtlasIcon'
import './discover.css'

export default function DiscoverWorld({ world, branch, savedAt, maps }: {
  world: string; branch: string | null; savedAt?: string; maps: string[]
}) {
  const query = useQuery({
    queryKey: ['lifeSummary', world, branch, savedAt],
    queryFn: () => api.getLifeSummary(world, branch),
    enabled: maps.length > 0, retry: false, staleTime: 30_000,
  })
  const civ = query.data?.civilization
  const data = civ && !('error' in civ) && civ.discover
  if (!data || data.version !== 1 || !Array.isArray(data.cards) || !maps.includes(civ.planet?.id)) return null
  const cards = data.cards.filter(validCard)
  return cards.length ? <Deck key={JSON.stringify([world, branch, data.grid, cards[0].points[0].id])}
    world={world} branch={branch} planet={civ.planet.id} data={{ ...data, cards }} /> : null
}

function Deck({ world, branch, planet, data }: {
  world: string; branch: string | null; planet: string; data: Discovery
}) {
  const { t, i18n } = useTranslation('map')
  const location = useLocation()
  const { cards } = data
  // A history entry owns its deck. Going Back restores it without touching world files.
  const key = ['discover', location.key, world, branch, planet, data.grid, cards[0].points[0].id].join(':')
  const [index, setIndex] = useState(() => {
    try {
      const i = Number(sessionStorage.getItem(key))
      if (Number.isInteger(i) && cards[i]) return i
    } catch { /* memory-only browsing */ }
    return 0
  })
  const [open, setOpen] = useState(false)
  const [month, setMonth] = useState<number>()
  const current = cards[index] ? index : 0
  const card = cards[current], group = current - current % 3
  function choose(i: number) {
    setIndex(i)
    setOpen(false)
    setMonth(undefined)
    try { sessionStorage.setItem(key, String(i)) } catch { /* optional */ }
  }
  const [a, b] = card.points
  const num = (n?: number | null) => n == null ? '—' : Math.round(n).toLocaleString(i18n.language)
  const names = (entry: DiscoveryCard) => entry.points.map(p => p.name || settlementUrlKey(p.id))
  const [first, second] = names(card)
  const layer = card.kind === 'temperature' ? 'temperature' : card.kind === 'rain' ? 'precipitation' : 'terrain'
  const query = new URLSearchParams({ layer })
  if (layer !== 'terrain') query.set('detail', 'downscaled')
  if (branch) query.set('branch', branch)
  if (b) query.set('compare', compareParam(world, branch, planet, [sitePoint(a), sitePoint(b)]))
  else {
    query.set('overlays', 'settlements')
    query.set('settlement', settlementUrlKey(a.id))
  }
  if (month != null) { query.set('monthly', '1'); query.set('month', String(month)) }
  const values = { first, second, distance: num(card.km), delta: Math.abs((a.temperature ?? 0) - (b?.temperature ?? 0)).toFixed(1),
    wetA: wetSeason(a.months)?.percent.toFixed(1), wetB: wetSeason(b?.months)?.percent.toFixed(1),
    population: num(a.population), height: num(a.height), count: num(card.count ?? data.count),
    ties: card.ties && card.ties > 1 ? t('compare.ties', { n: card.ties }) : '' }
  return <section className="overview-panel discover" aria-label={t('compare.discover')}>
    <header><h2 className="overview-heading"><AtlasIcon name="globe" />{t('compare.discover')}</h2>
      {cards.length > 3 && <button type="button" onClick={() => choose(group + 3 < cards.length ? group + 3 : 0)}>
        {Math.floor(current / 3) + 1} / {Math.ceil(cards.length / 3)} {t('compare.next')} ↻</button>}</header>
    <div className="discover-grid">
      <div>
        <h3>{t('compare.title.' + card.kind, values)}</h3>
        <p>{t('compare.fact.' + card.kind, values)}</p>
        <div className="discover-actions">
          <Link to={worldMapPath(world, planet) + '?' + query}>{t(b ? 'compare.go' : 'compare.visit')} ↗</Link>
          <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{t(open ? 'compare.fold' : 'compare.evidence')}</button>
        </div>
        {open && <div className="discover-proof">
          <div>{card.points.map((p, i) => <div key={p.id}>
            <strong data-place={i}>{i ? 'B' : 'A'} {names(card)[i]}</strong>
            <div>{p.lat.toFixed(2)}° · {p.lon.toFixed(2)}°</div>
            <div>{t('compare.site')} {num(p.height)} m</div>
            <div>{p.temperature?.toFixed(1) ?? '—'} °C · {num(p.rainfall)} mm</div>
          </div>)}</div>
          {card.kind === 'rain' && <RainChart rows={[a.months!, b.months!]} labels={names(card)} month={month} onMonth={setMonth} equinox />}
          <p>{t('compare.note.' + card.kind, values)}</p>
        </div>}
      </div>
      {cards.length > 1 && <aside>{cards.slice(group, group + 3).map((entry, k) => group + k !== current &&
        <button key={entry.points[0].id} type="button" onClick={() => choose(group + k)}>
          <span>{names(entry).join(' · ')}</span>
          {t('compare.title.' + entry.kind, { distance: num(entry.km) })} <b>›</b>
        </button>)}</aside>}
    </div>
  </section>
}
