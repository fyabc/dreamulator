import { simulationCells } from '../../api/resultContract'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { api } from '../../api/client'
import { worldBranchesKey } from '../../api/worldBranches'
import { worldOverviewPath } from '../../projects/projectStore'
import type { LastWorld } from '../../utils/lastWorld'
import { WorldLoadingLabel, WorldStatsPlaceholder } from './WorldLoading'
import AtlasIcon from '../AtlasIcon'

interface Props {
  world: string
  name: string
  browser: boolean
  last: LastWorld | null
}

export default function FeaturedWorld({ world, name, browser, last }: Props) {
  const { t, i18n } = useTranslation('worlds')
  const branches = useQuery({
    queryKey: worldBranchesKey(world),
    queryFn: () => api.listBranches(world),
    enabled: !!last?.branch && !browser,
    retry: false,
  })
  const branch = !browser && last?.branch && branches.data?.some(item => item.name === last.branch)
    ? last.branch : null
  const { data: available, isPending: findingMaps } = useQuery({
    queryKey: ['mapPlanets', world, branch],
    queryFn: () => api.listMapPlanets(world, branch),
    enabled: !branches.isLoading,
    retry: false,
  })
  const planet = last?.planetId && available?.includes(last.planetId) ? last.planetId : available?.[0]
  const { data: meta, isLoading: loadingMeta } = useQuery({
    queryKey: ['mapMeta', world, planet, branch],
    queryFn: () => api.getMapMeta(world, planet!, branch),
    enabled: !!planet, retry: false,
  })
  const { data: bodies, isLoading: loadingBodies } = useQuery({
    queryKey: ['worldPlanets', world, branch],
    queryFn: () => api.getPlanets(world, branch),
    enabled: !!planet && !browser, retry: false,
  })
  const resolving = branches.isLoading || findingMaps
  const body = bodies?.find(item => item.id === planet)
  const bodyName = body?.name
  const host = bodies?.find(item => item.id === body?.orbits)
  const showGiant = host?.planet_type === 'gas_giant'
  const title = !browser && typeof bodyName === 'string' && bodyName.trim() ? bodyName : name
  const bilingual = title.match(/^([\p{Script=Han}\s]+) · ([A-Za-z].*)$/u)
  const heading = bilingual ? bilingual[i18n.language.startsWith('zh') ? 1 : 2] : title
  const overview = worldOverviewPath(world)
  const suffix = branch ? '?' + new URLSearchParams({ branch }) : ''
  const resume = !!last && last.branch === branch && last.planetId === planet && !!planet
  const projection = resume && last.path.startsWith(overview + '/map/') ? 'map' : 'globe'
  const target = planet ? `${overview}/${projection}/${encodeURIComponent(planet)}${suffix}` : overview + suffix
  const number = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 0 })
  const cells = simulationCells(meta)
  const details = [
    meta?.radius_km && t('library.radius', { radius: number.format(meta.radius_km) }),
    cells && t('library.cells', { cells: number.format(cells) }),
    meta?.voronoi_seed != null && t('library.seed', { seed: meta.voronoi_seed }),
  ].filter(Boolean)

  return <section className="featured-world world-space" aria-labelledby="featured-title">
    {!resolving && !loadingBodies && <div aria-hidden="true" className="world-cover" data-giant={showGiant} />}
    <div className="world-intro">
      <p className="flex items-center gap-2 text-[13px] font-medium text-neon-cyan">
        <AtlasIcon name={resume ? 'clock' : 'compass'} className="size-4 shrink-0" />
        <span className="shrink-0">{t(resume ? 'library.recent' : 'library.featured')}</span>
        <span className="opacity-60">/</span>
        <span className="truncate" title={name}>{name}{branch && ' · ' + branch}</span>
      </p>
      <h2 id="featured-title" title={title}>{heading}</h2>
      {resolving || loadingMeta
        ? <WorldStatsPlaceholder />
        : <p className="world-stats">{details.length ? details.join('　·　') : t('library.overviewHint')}</p>}
      {resolving ? <div className="mt-6 flex min-h-11 items-center md:min-h-[38px]">
        <WorldLoadingLabel>{t('library.loadingMap')}</WorldLoadingLabel>
      </div> : <div className="mt-6 flex flex-wrap items-center gap-2">
        <Link to={target} className="atlas-primary">
          {t(!planet ? 'action.worldOverview' : resume ? 'library.resume' : 'library.explore')}
          <AtlasIcon name="arrow" className="size-4" />
        </Link>
        {planet && <Link to={overview + suffix} className="atlas-text-action px-3 text-space-text hover:underline">
          {t('action.worldOverview')}
        </Link>}
      </div>}
    </div>
  </section>
}
