import { useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'
import { subjectMode } from './subjectMode'
import './subjectOverview.css'

export interface SubjectContent {
  summary: ReactNode
  results: ReactNode
  pending?: boolean
  inputsOnly?: boolean
  resultLabel?: string
}

interface Props extends SubjectContent {
  world: string
  branch: string | null
  subject: string
  filenames: string[]
  writeLink?: string
  children: ReactNode
}

/** The summary stays visible. Only the selected pane mounts, including its document request. */
export default function SubjectOverview({
  world, branch, subject, filenames, writeLink, summary, results, pending, inputsOnly, resultLabel, children,
}: Props) {
  const { t } = useTranslation('worlds')
  const [search, setSearch] = useSearchParams()
  const storageKey = 'subject-view:' + JSON.stringify([world, branch, subject])
  const [preferDocs, setPreferDocs] = useState(() => {
    try { return localStorage.getItem(storageKey) === 'docs' } catch { return false }
  })
  const reading = subjectMode(filenames, search.get('doc'), preferDocs, !!pending || results != null)
  const switchTo = (docs: boolean) => {
    setPreferDocs(docs)
    try { localStorage.setItem(storageKey, docs ? 'docs' : 'results') } catch { /* Session only. */ }
    if (!docs && search.has('doc')) {
      const next = new URLSearchParams(search)
      next.delete('doc')
      setSearch(next, { replace: true })
    }
  }
  return <div className="subject-overview">
    {summary}
    {!!filenames.length && results != null && <div className="subject-mode" role="group" aria-label={t('subject.view')}>
      <button type="button" aria-pressed={!reading} onClick={() => switchTo(false)}>
        <AtlasIcon name="overview" />{resultLabel ?? t(inputsOnly ? 'subject.inputs' : 'subject.results')}
      </button>
      <button type="button" aria-pressed={reading} onClick={() => switchTo(true)}>
        <AtlasIcon name="notebook" />{t('subject.docs')}<span>{filenames.length}</span>
      </button>
    </div>}
    {reading ? children : results}
    {!filenames.length && writeLink && <Link className="subject-write" to={writeLink}>{t('notes.add')}</Link>}
  </div>
}
