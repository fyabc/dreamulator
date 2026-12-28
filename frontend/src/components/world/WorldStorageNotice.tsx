import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { storageIssue } from '../../projects/projectStore'

export default function WorldStorageNotice({ query, showWorlds = false }: {
  query: { error: unknown; isFetching: boolean; refetch: () => Promise<unknown> }
  showWorlds?: boolean
}) {
  const { t } = useTranslation('worlds')
  return <div role="alert" className="flex flex-wrap items-center gap-3 text-sm leading-relaxed">
    <p className="max-w-2xl text-amber-200">{t(storageIssue(query.error) ?? 'worldData.unreadable')}</p>
    <button type="button" className="atlas-tool-button" disabled={query.isFetching}
      onClick={() => void query.refetch()}>{t('common:action.retry')}</button>
    {showWorlds && <Link to="/worlds" className="atlas-text-action">{t('worldData.browsePublished')}</Link>}
  </div>
}
