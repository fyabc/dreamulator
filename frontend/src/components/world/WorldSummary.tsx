import StellarArtwork from './StellarArtwork'
import { useTranslation } from 'react-i18next'
import { WorldLoadingLabel, WorldPlaceholder } from './WorldLoading'
import AtlasIcon from '../AtlasIcon'

interface SummaryProps {
  metadata?: {
    description?: string
    tags?: string[]
    created?: string
    version?: string
    dreamulator_version?: string
  }
  title: string
  seed?: number
  system?: {
    name?: string
    stars?: { id: string }[]
    orbits?: { body_id: string; parent_id: string }[]
  } | null
  loading: boolean
  openAstronomy: () => void
}

function creationDate(value: string, language: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  // Plain dates have no time zone. Show actual timestamps in the visitor's local time.
  return date.toLocaleDateString(language, {
    dateStyle: 'medium', timeZone: value.length === 10 ? 'UTC' : undefined,
  })
}

export default function WorldSummary({ metadata, title, seed, system, loading, openAstronomy }: SummaryProps) {
  const { t, i18n } = useTranslation('worlds')
  const created = metadata?.created
  const hasSystem = system && Boolean(system.name || system.stars?.length || system.orbits?.length)
  const hasFacts = Boolean(created || seed != null || metadata?.version || metadata?.dreamulator_version)
  if (!metadata && seed == null && !hasSystem && !loading) return null

  return <div className="overview-summary">
    <section className="overview-panel overview-info">
      <h2 className="overview-heading">
        <AtlasIcon name="overview" />{t('detail.metadata')}
      </h2>
      {metadata?.description && metadata.description !== title && <p className="text-sm leading-6 text-space-text">{metadata.description}</p>}
      {!!metadata?.tags?.length && <ul className="flex flex-wrap gap-2">
        {metadata.tags.map(tag => <li key={tag} className="overview-tag">{tag}</li>)}
      </ul>}
      {hasFacts && <dl className="overview-facts">
        {created && <div>
          <dt>{t('detail.created')}</dt>
          <dd><time dateTime={created} title={created}>{creationDate(created, i18n.language)}</time></dd>
        </div>}
        {seed != null && <div><dt>{t('detail.seed')}</dt><dd>{seed}</dd></div>}
        {metadata?.version && <div><dt>{t('detail.version')}</dt><dd>{metadata.version}</dd></div>}
        {metadata?.dreamulator_version && <div>
          <dt>{t('detail.dreamulatorVersion')}</dt><dd>{metadata.dreamulator_version}</dd>
        </div>}
      </dl>}
      {loading && !metadata && <>
        <WorldLoadingLabel>{t('library.loadingOverview')}</WorldLoadingLabel>
        <WorldPlaceholder className="h-4 w-5/6" />
        <WorldPlaceholder className="h-4 w-3/5" />
        <div aria-hidden="true" className="overview-facts">
          {[0, 1, 2].map(index => <WorldPlaceholder key={index} className="h-10 w-1/5" />)}
        </div>
      </>}
    </section>
    {hasSystem ? <button type="button" onClick={openAstronomy} className="overview-system" title={t('tab.astronomy')}>
      <StellarArtwork system={system} />
      <span className="flex items-center gap-2 text-sm text-neon-cyan">
        <AtlasIcon name="orbit" />{t('detail.starSystem')}
      </span>
      <span className="overview-system-name">{system.name || t('tab.astronomy')}</span>
      <span className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-slate-300">
        {system.stars && <span>{t('field.stars')}{system.stars.length}</span>}
        {system.orbits && <span>{t('field.orbit')}{system.orbits.length}</span>}
        <AtlasIcon name="arrow" className="ms-auto size-5 text-neon-cyan" />
      </span>
    </button> : loading && <div aria-hidden="true" className="overview-system motion-safe:animate-pulse" />}
  </div>
}
