import { hasDesignRecord } from './world/designNotes'
import SubjectOverview, { type SubjectContent } from './world/SubjectOverview'
import { useState, useMemo, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { DocumentReader, DecisionStatus } from './DocumentReader'
import { Link } from 'react-router-dom'
import type { Note } from '../projects/noteText'
import { protectedDecision, type Subject } from '../projects/settingFiles'
import { api } from '../api/client'

export interface LayerDocumentsProps {
  overview?: SubjectContent
  worldName: string
  layer: Subject
  notes: Note[]
  local: boolean
  writable: boolean
  branch: string | null
}

/** Category labels for grouping documents in the sidebar.
 *  Covers all layer types. The getCategory() function uses prefix matching,
 *  so `stellar_params` matches `stellar`, `climate_zones` matches `climate`, etc.
 */
const CATEGORY_ORDER: [string, string][] = [
  // Universal
  ['overview', 'docCategory.overview'],

  // Astronomy layer
  ['stellar', 'docCategory.stellar'],
  ['orbital', 'docCategory.orbital'],
  ['satellite', 'docCategory.satellite'],

  // Geological layer
  ['physical', 'docCategory.physical'],
  ['tidal', 'docCategory.tidal'],
  ['tectonic', 'docCategory.tectonic'],
  ['hydro', 'docCategory.hydro'],

  // Climate layer
  ['dynamics', 'docCategory.dynamics'],
  ['climate', 'docCategory.climate'],

  // Ecology layer
  ['species', 'docCategory.species'],
  ['ecosystem', 'docCategory.ecosystem'],

  // Civilization layer
  ['timeline', 'docCategory.timeline'],
  ['thematic', 'docCategory.thematic'],
  ['geopolitical', 'docCategory.geopolitical'],
  ['microhistory', 'docCategory.microhistory'],
  ['creative', 'docCategory.creative'],

  // Fallback for any other type
  ['', 'docCategory.other'],
]

function getCategory(type: string): string {
  for (const [key] of CATEGORY_ORDER) {
    if (key && type.startsWith(key)) return key
  }
  // Unknown types fall into the catch-all '' (其他) category
  return ''
}

export default function LayerDocuments(props: LayerDocumentsProps) {
  const { worldName, layer, branch, notes, local, writable, overview } = props
  const { t } = useTranslation('worlds')
  // Fetch document list (design-notes has its own endpoint)
  const isDesignNotes = layer === 'design-notes'
  const { data: published, isLoading, isError } = useQuery({
    queryKey: ['layer-documents', worldName, layer, branch],
    queryFn: () =>
      isDesignNotes
        ? api.listDesignDocuments(worldName, branch)
        : api.listLayerDocuments(worldName, layer, branch),
    enabled: !local && !!worldName && !!layer,
    staleTime: isDesignNotes ? 30_000 : 0,
    retry: false,
  })

  const documents = useMemo(() => {
    const available = published ?? []
    const personal = notes.map(note => ({
      filename: note.name, title: note.title, status: note.status, type: note.kind, note,
    }))
    return [...(isDesignNotes ? available.filter(hasDesignRecord) : available), ...personal]
  }, [published, notes, isDesignNotes])
  const reader = <DocumentPane {...props} documents={documents} isLoading={isLoading} isError={isError} />
  if (!overview) return reader
  const writeLink = writable && !branch && !isLoading && !isError
    ? '/worlds/' + encodeURIComponent(worldName) + '/notes?subject=' + layer : undefined
  return <>
    <SubjectOverview key={JSON.stringify([worldName, branch, layer])} {...overview}
      world={worldName} subject={layer} branch={branch} writeLink={writeLink}
      filenames={documents.map(item => item.filename)}>
      {reader}
    </SubjectOverview>
    {isError && <p className="text-sm text-amber-300">{t('notes.readFailed')}</p>}
  </>
}

function DocumentPane({ worldName, layer, branch, writable, local, documents, isLoading, isError }:
  LayerDocumentsProps & { documents: any[]; isLoading: boolean; isError: boolean }) {
  const isDesignNotes = layer === 'design-notes'
  const [searchParams, setSearchParams] = useSearchParams()
  const [navOpen, setNavOpen] = useState(false)
  const [showSuperseded, setShowSuperseded] = useState(false)
  const { t } = useTranslation('worlds')

  // Selected document is persisted in the URL (?doc=<filename>) so a refresh
  // or a shared link restores the same document.
  const docParam = searchParams.get('doc')

  // Resolve the effective document: the URL param if it names a doc in this
  // layer, else _overview.md, else the first doc.  A stale `doc` (e.g. a shared
  // link whose `tab` points at another layer) silently falls back.
  const effectiveDoc = useMemo(() => {
    if (docParam && documents?.some((d: any) => d.filename === docParam)) return docParam
    if (!documents || documents.length === 0) return null
    if (documents.some((d: any) => d.filename === '_overview.md')) return '_overview.md'
    // Design notes: open the README index by default
    if (isDesignNotes) {
      const readme = documents.find((d: any) => d.filename.toLowerCase() === 'readme.md')
      if (readme) return readme.filename
    }
    return documents[0].filename
  }, [docParam, documents, isDesignNotes])

  const selectDoc = useCallback(
    (filename: string) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          next.set('doc', filename)
          return next
        },
        { replace: true },
      )
    },
    [setSearchParams],
  )

  const selected = documents.find(doc => doc.filename === effectiveDoc)
  const inline: Note | undefined = selected?.note
  // Fetch selected document content (design-notes has its own endpoint)
  const { data: remote, isError: readError } = useQuery({
    queryKey: ['layer-document', worldName, layer, effectiveDoc, branch],
    queryFn: () =>
      isDesignNotes
        ? api.getDesignDocument(worldName, effectiveDoc!, branch)
        : api.getLayerDocument(worldName, layer, effectiveDoc!, branch),
    enabled: !local && !inline && !!worldName && !!layer && !!effectiveDoc,
    retry: false,
  })

  // Group documents by category
  const grouped = useMemo(() => {
    if (!documents?.length) return []
    const groups: Record<string, any[]> = {}
    for (const doc of documents) {
      const cat = getCategory(doc.type ?? '')
      if (!groups[cat]) groups[cat] = []
      groups[cat].push(doc)
    }
    return CATEGORY_ORDER.filter(([key]) => groups[key]).map(([key, labelKey]) => ({
      key,
      label: t(labelKey),
      docs: groups[key],
    }))
  }, [documents])

  // Design notes get status-aware grouping instead of type categories:
  // README pinned first, active notes by number, superseded/deprecated
  // collapsed at the bottom (server already sorts by filename).
  const designGroups = useMemo(() => {
    if (!isDesignNotes || !documents?.length) return null
    const isHistorical = (s?: string) => /^(superseded|deprecated)/i.test(s || '')
    const isReadme = (d: any) => d.filename.toLowerCase() === 'readme.md'
    return {
      readme: documents.filter((d: any) => isReadme(d)),
      active: documents.filter((d: any) => !isReadme(d) && !isHistorical(d.status)),
      superseded: documents.filter((d: any) => !isReadme(d) && isHistorical(d.status)),
    }
  }, [isDesignNotes, documents])

  const activeDoc = inline ? { content: inline.body } : remote
  const locked = protectedDecision(layer, selected?.type ?? '', selected?.status ?? '')
  const params = new URLSearchParams({ subject: layer })
  if (effectiveDoc) params.set('doc', effectiveDoc)
  const action = writable && !branch && <Link
    className="shrink-0 text-sm text-neon-cyan hover:underline"
    to={'/worlds/' + encodeURIComponent(worldName) + '/notes?' + params}>
    {t(!effectiveDoc ? 'notes.add' : locked ? 'notes.open' : 'notes.editHere')}
  </Link>
  if (!documents.length) return isLoading ? null : isError ? <p>{t('notes.readFailed')}</p> : action
  const reader = activeDoc ? <>
    {activeDoc.rendered === false && <p className="mb-3 text-xs text-amber-300">{t('status.documentNotRendered')}</p>}
    <DocumentReader key={effectiveDoc} content={activeDoc.content} filenames={documents.map(d => d.filename)}
      onSelect={selectDoc} personal={!!inline} />
  </> : readError ? <p>{t('notes.readFailed')}</p> : null

  if (!isDesignNotes) return <section className="glass-panel overflow-hidden min-w-0">
    <div className="flex items-center justify-between flex-wrap gap-3 border-b border-space-border px-4 py-3">
      {documents.length > 1 ? <select aria-label={t('doc.toc')} value={effectiveDoc ?? ''}
        onChange={e => selectDoc(e.target.value)}
        className="min-w-0 max-w-full truncate rounded-lg border border-space-border bg-space-surface px-3 py-2 text-sm text-gray-100">
        {grouped.map(group => <optgroup key={group.key} label={group.label}>
          {group.docs.map(doc => <option key={doc.filename} value={doc.filename}>{doc.title || doc.filename}</option>)}
        </optgroup>)}
      </select> : <span className="text-sm text-gray-300 break-words">{selected.title || effectiveDoc}</span>}
      {action}
    </div>
    <div className="overflow-auto p-4 sm:p-6">{reader}</div>
  </section>

  return (
    <div>
      {/* Mobile: TOC toggle button */}
      <button
        onClick={() => setNavOpen(!navOpen)}
        className="lg:hidden flex items-center gap-2 mb-3 px-3 py-2 rounded-lg text-sm
          bg-space-surface/60 text-gray-300 border border-space-border hover:bg-space-surface/80 transition-colors"
      >
        <span>📑</span>
        <span>{t('doc.toc')}</span>
        <span className="text-gray-500 text-xs ml-auto">
          {effectiveDoc ? (documents.find((d: any) => d.filename === effectiveDoc)?.title || effectiveDoc) : t('doc.selectDoc')}
        </span>
        <span className="text-gray-500">{navOpen ? '▲' : '▼'}</span>
      </button>

      {/* Mobile nav backdrop */}
      {navOpen && (
        <div
          className="lg:hidden fixed inset-0 bg-black/50 z-40"
          onClick={() => setNavOpen(false)}
        />
      )}

      <div className="flex gap-4">
        {/* Sidebar — drawer on mobile, fixed on desktop */}
        <nav className={`
          fixed lg:static inset-y-0 left-0 z-50 lg:z-auto
          w-64 lg:w-56 shrink-0 bg-gray-900 lg:bg-transparent
          space-y-4 overflow-y-auto max-h-[80vh] lg:max-h-none
          p-4 lg:p-0 lg:sticky lg:top-4 lg:self-start
          transition-transform duration-200 ease-in-out
          ${navOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}
        `}>
          {/* Mobile close */}
          <div className="lg:hidden flex justify-between items-center mb-3 pb-2 border-b border-space-border">
            <span className="text-sm font-semibold text-gray-300">{t('doc.docToc')}</span>
            <button
              onClick={() => setNavOpen(false)}
              className="text-gray-400 hover:text-white text-lg"
            >
              ✕
            </button>
          </div>

          {designGroups && (
            <>
              {designGroups.readme.map((doc: any) => (
                <ul key={doc.filename} className="space-y-0.5">
                  <li>
                    <button
                      onClick={() => { selectDoc(doc.filename); setNavOpen(false) }}
                      className={`w-full text-left px-2.5 py-1.5 rounded text-sm font-medium transition-colors ${
                        effectiveDoc === doc.filename
                          ? 'bg-neon-cyan/10 text-neon-cyan border-l-2 border-neon-cyan'
                          : 'text-gray-300 hover:text-gray-100 hover:bg-space-surface/60'
                      }`}
                    >
                      {doc.title || doc.filename}
                    </button>
                  </li>
                </ul>
              ))}
              <div>
                <h4 className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1.5 px-1">
                  {t('doc.decisionsSection')}
                </h4>
                <ul className="space-y-0.5">
                  {designGroups.active.map((doc: any) => (
                    <li key={doc.filename}>
                      <button
                        onClick={() => { selectDoc(doc.filename); setNavOpen(false) }}
                        className={`w-full text-left px-2.5 py-1.5 rounded text-sm transition-colors ${
                          effectiveDoc === doc.filename
                            ? 'bg-neon-cyan/10 text-neon-cyan border-l-2 border-neon-cyan'
                            : 'text-gray-400 hover:text-gray-200 hover:bg-space-surface/60'
                        }`}
                      >
                        {doc.title || doc.filename}
                        <DecisionStatus status={doc.status} />
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
              {designGroups.superseded.length > 0 && (
                <div>
                  <button
                    onClick={() => setShowSuperseded((v) => !v)}
                    className="w-full text-left text-xs font-semibold text-gray-500 uppercase
                      tracking-wide mb-1.5 px-1 hover:text-gray-300 transition-colors"
                  >
                    {showSuperseded ? '▾' : '▸'} {t('doc.supersededSection')} · {designGroups.superseded.length}
                  </button>
                  {showSuperseded && (
                    <ul className="space-y-0.5">
                      {designGroups.superseded.map((doc: any) => (
                        <li key={doc.filename}>
                          <button
                            onClick={() => { selectDoc(doc.filename); setNavOpen(false) }}
                            className={`w-full text-left px-2.5 py-1.5 rounded text-sm transition-colors ${
                              effectiveDoc === doc.filename
                                ? 'bg-neon-cyan/10 text-neon-cyan border-l-2 border-neon-cyan'
                                : 'text-gray-500 hover:text-gray-300 hover:bg-space-surface/60'
                            }`}
                          >
                            {doc.title || doc.filename}
                            <DecisionStatus status={doc.status} />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </nav>

        {/* Content */}
        <div className="flex-1 min-w-0 glass-panel p-4 sm:p-6 overflow-auto">
          <div className="flex flex-wrap items-center justify-between mb-3 gap-2">
            <span className="text-xs text-gray-400 break-all">{effectiveDoc} <DecisionStatus status={selected?.status} /></span>
            {action}
          </div>
          {reader}
        </div>
      </div>
    </div>
  )
}
