import { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { DocumentReader, DecisionStatus } from '../components/DocumentReader'
import { api, ApiError } from '../api/client'
import { isStaticMode } from '../api/mode'
import AtlasIcon from '../components/AtlasIcon'
import { useWorldScope } from '../components/world/useWorldScope'
import { projectsKey, worldDataPath } from '../projects/projectStore'
import { worldOverviewPath } from '../projects/worldRoutes'
import { freshNote, proposeRevision, noteChange, readNote, type Note } from '../projects/noteText'
import { protectedDecision, identifyNote, maxNoteBytes, subjects, type SettingsFiles, type Subject } from '../projects/settingFiles'
import { downloadBlob } from '../utils/downloadBlob'
import './settingNotebook.css'

const empty: SettingsFiles = {}
type Filter = Subject | 'all' | 'trash'
type ErrorCode = 'conflict' | 'storage' | 'failed' | 'invalid' | 'tooLarge' | 'recovered'
const draftKey = (id: string) => 'dreamulator:note-draft:' + (isStaticMode() ? 'browser:' : 'api:') + id
function recall(id: string): Note | null {
  try { return JSON.parse(sessionStorage.getItem(draftKey(id)) ?? 'null') }
  catch { return null }
}

export default function SettingNotebook() {
  const scope = useWorldScope()
  const { t } = useTranslation('worlds')
  const project = !!scope?.browserWorld
  const readonly = isStaticMode() ? !project : ['demo', 'earth'].includes(scope?.id.toLowerCase() ?? '')
  if (!scope) return null
  return <Notebook key={scope.id + String(readonly)} id={scope.id} world={scope.name} branch={scope.branch}
    readonly={readonly} hint={t(readonly ? 'notes.readOnly' : project ? 'notes.local' : 'notes.native')} />
}

function Notebook({ id, world, readonly, hint, branch }: {
  id: string; world: string; readonly: boolean; hint: string; branch: string | null
}) {
  const { t } = useTranslation('worlds', { keyPrefix: 'notes' })
  const client = useQueryClient()
  const [search] = useSearchParams()
  const queryKey = ['setting-files', id]
  const query = useQuery({ queryKey, queryFn: () => api.settingFiles(id), retry: false, enabled: !readonly })
  const files = query.data ?? empty
  const list = useMemo(() => Object.entries(files).map(([path, source]) => readNote(path, source))
    .sort((a, b) => subjects.indexOf(a.subject) - subjects.indexOf(b.subject) ||
      Number(b.kind === 'overview') - Number(a.kind === 'overview') || a.name.localeCompare(b.name)), [files])
  const [savedDraft] = useState(() => readonly ? null : recall(id))
  const [starting, setStarting] = useState(false)
  const [draft, setDraft] = useState<Note | null>(savedDraft)
  const [chosen, setChosen] = useState(search.get('doc') ?? '')
  const [subject, setSubject] = useState<Filter>(() => subjects.find(s => s === search.get('subject')) ?? 'all')
  const [kind, setKind] = useState('all')
  const [keyword, setKeyword] = useState('')
  const [preview, setPreview] = useState(false)
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<ErrorCode | null>(savedDraft ? 'recovered' : null)
  const [composing, setComposing] = useState(false)
  const currentItem = useRef<HTMLButtonElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const titleInput = useRef<HTMLInputElement>(null)
  const lock = useRef(false)
  const trash = subject === 'trash'
  const visible = list.filter(n => n.trash === trash && (trash || subject === 'all' || subject === n.subject)
    && (kind === 'all' || kind === n.kind) && [n.title, n.body, n.tags, n.name].some(value => value.toLowerCase().includes(keyword.trim().toLowerCase())))
  const note = draft ?? visible.find(n => n.previous?.path === chosen) ?? visible.find(n => n.name === chosen) ?? visible[0]
  const locked = !!note?.previous && protectedDecision(note.subject, note.kind, note.status)
  const reading = preview || locked || !!note?.trash
  const siblings = list.filter(n => n.subject === note?.subject && n.trash === note?.trash)
  const template = reading && !draft && note?.template && !note.trash && !isStaticMode() && !readonly
  const rendered = useQuery({
    queryKey: ['layer-document', id, note?.subject, note?.name, null],
    queryFn: () => api.getLayerDocument(id, note!.subject, note!.name, null),
    enabled: !!template, retry: false,
  })
  const blocked = busy || !!draft
  const unsaved = !!draft && !draft.title.trim()
  const total = list.filter(n => !n.trash).length

  useEffect(() => {
    currentItem.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [note?.previous?.path, subject, kind, keyword])

  function edit(value: Note) {
    setStarting(false)
    setDraft(value)
    setIssue(current => current === 'conflict' && value.previous ? current : null)
  }

  function begin(value: Note) {
    setSubject('all')
    setKind('all')
    setKeyword('')
    setPreview(false)
    edit(value)
    requestAnimationFrame(() => titleInput.current?.select())
  }

  async function save(value: Note) {
    if (lock.current || !value.title.trim() || readonly) return
    lock.current = true
    setStarting(false)
    setBusy(true)
    setIssue(null)
    try {
      const change = noteChange(value, files)
      if (new Blob([change.source]).size > maxNoteBytes) { setIssue('tooLarge'); return }
      await api.saveSettingFile(id, change)
      const previous = { path: change.path, source: change.source }
      client.setQueryData<SettingsFiles>(queryKey, current => {
        const next = { ...current }
        if (change.previous) delete next[change.previous.path]
        next[change.path] = change.source
        return next
      })
      void client.invalidateQueries({ queryKey: projectsKey })
      void client.invalidateQueries({ queryKey: ['layer-documents', id] })
      void client.invalidateQueries({ queryKey: ['layer-document', id] })
      setChosen(change.path)
      if (keyword && ![value.title, value.tags, value.body].some(v => v.toLowerCase().includes(keyword.trim().toLowerCase()))) setKeyword('')
      setDraft(now => now === value ? null : now && { ...now, name: identifyNote(change.path)!.name, previous })
      if (change.previous && readNote(change.previous.path, change.previous.source).trash !== value.trash) {
        setSubject(value.trash ? 'trash' : 'all')
        setKeyword('')
        setPreview(false)
      } else if (subject !== 'all' && subject !== value.subject) setSubject('all')
    } catch (error) {
      if ((error instanceof ApiError && error.status === 409) || (error instanceof Error && error.message === 'conflict')) {
        setIssue('conflict')
        void query.refetch()
      } else setIssue(error instanceof DOMException && error.name === 'QuotaExceededError' ? 'storage' : 'failed')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  useEffect(() => {
    if (readonly) return
    try {
      if (draft) sessionStorage.setItem(draftKey(id), JSON.stringify(draft))
      else sessionStorage.removeItem(draftKey(id))
    } catch { /* The open editor still supports downloading a copy. */ }
    if (!draft) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [draft, id, readonly])

  useEffect(() => {
    if (!draft || starting || busy || composing || issue || unsaved) return
    const timer = window.setTimeout(() => void save(draft), 850)
    return () => clearTimeout(timer)
    // Only the pending revision should restart the debounce.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, starting, busy, composing, issue, unsaved])

  function followReference(filename: string) {
    const target = siblings.find(item => item.name === filename)
    if (!target?.previous || blocked) return
    setSubject(target.subject)
    setKeyword('')
    setKind('all')
    setChosen(target.previous.path)
    setPreview(true)
    setIssue(null)
  }

  function newPage(section: Subject) {
    const base = t('untitled')
    let title = base
    for (let n = 2; list.some(x => x.title === title); n++) title = base + ' ' + n
    begin(freshNote(section, title))
    setStarting(true)
  }

  async function importText(file: File) {
    if (file.size > maxNoteBytes) { setIssue('tooLarge'); return }
    setBusy(true)
    try {
      const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer())
      if (raw.includes('\0')) throw new Error('binary')
      const value = freshNote(subject === 'all' || trash ? 'overview' : subject, file.name.replace(/\.(md|txt|markdown)$/i, ''), raw)
      const base = value.title + ' ' + t('copy')
      for (let n = 1; list.some(item => item.title === value.title); n++) {
        value.title = n === 1 ? base : base + ' ' + n
      }
      begin(value)
    } catch { setIssue('invalid') }
    finally { setBusy(false) }
  }

  function exportText(value: Note) {
    const raw = draft ? noteChange(value).source : value.previous!.source
    const name = (value.title.trim() || t('untitled')).replace(/[\\/:*?"<>|]/g, '_').slice(0, 90)
    downloadBlob(new Blob([raw], { type: 'text/markdown;charset=utf-8' }), name + '.md')
  }

  const section = subject === 'all' || trash ? 'overview' : subject
  const basePath = worldOverviewPath(id)
  const group = (s: Filter) => t('groups.' + s)

  return <div className="notebook">
    <header className="nb-head">
      <div><h1><AtlasIcon name="notebook" />{t('heading')}<small>{world}</small></h1>
        <p>{hint} {branch && !readonly && t('shared')}</p></div>
      <div className="nb-actions">
        {readonly ? <Link className="accent" to="/new-world">{t('createWorld')}</Link> : <>
          {blocked ? <button disabled>{t('backup')}</button> : <Link to={worldDataPath(id, branch)}>{t('backup')}</Link>}
          <input type="file" hidden accept=".md,.markdown,.txt" ref={fileInput} onChange={event => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void importText(file)
          }} />
          <button disabled={blocked} onClick={() => fileInput.current?.click()}>{t('import')}</button>
          <button className="accent" disabled={blocked || query.isError} onClick={() => newPage(section)}><AtlasIcon name="plus" />{t('new')}</button>
        </>}
      </div>
    </header>
    {readonly ? <div className="nb-panel nb-welcome">
      <AtlasIcon name="notebook" /><h2>{t('example')}</h2><p>{t('exampleHelp')}</p>
      <Link to={basePath + (branch ? '?branch=' + encodeURIComponent(branch) : '')}>{t('overview')}</Link>
    </div> : <div className="nb-layout">
      <aside className="nb-panel nb-library">
        <label><AtlasIcon name="search" /><input type="search" value={keyword} disabled={blocked} placeholder={t('search')}
          aria-label={t('search')} onChange={e => { setKeyword(e.target.value); setPreview(false) }} /></label>
        <select value={subject} aria-label={t('filter')} disabled={blocked} onChange={e => {
          setSubject(e.target.value as Filter); setChosen(''); setPreview(false)
        }}>
          {(['all', ...subjects, 'trash'] as Filter[]).map(key => <option key={key} value={key}>{group(key)} · {key === 'all' ? total
            : list.filter(n => key === 'trash' ? n.trash : !n.trash && n.subject === key).length}</option>)}
        </select>
        <select value={kind} aria-label={t('kind')} disabled={blocked} onChange={e => {
          setKind(e.target.value); setChosen(''); setPreview(false)
        }}>
          {['all', 'article', 'overview', 'decision'].map(k => <option key={k} value={k}>{t('kinds.' + k)}</option>)}
        </select>
        <div className="nb-list">
          {visible.map(item => <button title={item.previous?.path} key={item.previous!.path} ref={item.previous!.path === note?.previous?.path ? currentItem : null} disabled={blocked} aria-current={item.previous!.path === note?.previous?.path}
            onClick={() => { setChosen(item.previous!.path); setPreview(false); setIssue(null) }}>
            <strong>{item.title || t('untitled')}</strong>
            <small>{group(item.subject)} {item.tags && ' · ' + item.tags}</small>
          </button>)}
          {visible.length === 0 && <p>{t(trash ? 'noTrash' : total ? 'noResults' : 'noPages')}</p>}
        </div>
        <button disabled={blocked} onClick={() => { setKeyword(''); setKind('all'); setSubject(trash ? 'all' : 'trash'); setPreview(false) }}>
          {t(trash ? 'back' : 'trash')} · {trash ? total : list.length - total}
        </button>
      </aside>
      <section className="nb-panel nb-paper">
        {(issue || unsaved) && <div role="alert">{t(issue ?? 'required')}
          {draft && <div className="nb-actions">
            {issue !== 'conflict' && !unsaved && <button disabled={busy || unsaved} onClick={() => void save(draft)}>{t('retry')}</button>}
            <button disabled={busy} onClick={() => begin({ ...draft, previous: null, original: draft.previous?.source ?? draft.original,
              name: '', id: crypto.randomUUID(), private: true, template: false, title: draft.title + ' ' + t('copy'), trash: false })}>{t('saveCopy')}</button>
            <button disabled={busy} onClick={() => { if (window.confirm(t('discardConfirm'))) {
              setDraft(null); setIssue(null); void query.refetch()
            } }}>{t('discard')}</button>
          </div>}
        </div>}
        {query.isError && <div role="alert">{t('readFailed')} <button onClick={() => void query.refetch()}>{t('retry')}</button></div>}
        {note ? <>
          <div className="nb-tools">
            <div className="nb-actions">
              {!note.trash && !locked && <><button aria-pressed={!preview} onClick={() => setPreview(false)}>{t('write')}</button>
                <button aria-pressed={preview} onClick={() => setPreview(true)}>{t('preview')}</button></>}
              <span role="status">{t(locked ? 'protected' : busy ? 'saving' : unsaved ? 'required' : draft ? 'pending' : note.trash ? 'trashed' : 'saved')}</span>
            </div>
            <div className="nb-actions">
              {starting && <button onClick={() => { setDraft(null); setStarting(false) }}>{t('cancel')}</button>}
              {draft && !issue && <button disabled={busy || unsaved} onClick={() => void save(draft)}>{t('save')}</button>}
              <button onClick={() => exportText(note)}><AtlasIcon name="download" />{t('export')}</button>
              {locked && !note.trash && <button className="nb-propose" disabled={blocked} onClick={() => {
                begin(proposeRevision(note, t('revisionTitle', { title: note.title }), t('basedOn')))
                setStarting(true)
              }}>{t('propose')}</button>}
              {!locked && <button disabled={blocked} onClick={() => {
                if (note.trash || window.confirm(t('confirm', { title: note.title }))) edit({ ...note, trash: !note.trash })
              }}>{t(note.trash ? 'restore' : 'remove')}</button>}
            </div>
          </div>
          <div className="nb-sheet" onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
              e.preventDefault()
              if (draft && !composing && !issue) void save(draft)
            } }}>
            {locked && <p className="nb-protection">{t('protectedHelp')}</p>}
            {reading ? <div className="nb-read-heading">
              <h2>{note.title}</h2>
              <p>{group(note.subject)}{note.tags && ' · ' + note.tags}</p>
            </div> : <>
              <input className="nb-title" aria-label={t('title')} ref={titleInput} value={note.title} placeholder={t('title')}
                onChange={e => edit({ ...note, title: e.target.value })} />
              <div className="nb-meta">
                <select aria-label={t('category')} value={note.subject}
                  onChange={e => edit({ ...note, subject: e.target.value as Subject })}>
                  {subjects.map(key => <option key={key} value={key}>{group(key)}</option>)}
                </select>
                <input aria-label={t('tags')} value={note.tags} placeholder={t('tags')}
                  onChange={e => edit({ ...note, tags: e.target.value })} />
              </div>
            </>}
            <div className="nb-origin">
              <span>{t('kinds.' + note.kind)}</span>
              <span>{t(note.private ? 'private' : 'authored')}</span>
              {note.template && <span>{t(template && rendered.data?.rendered ? 'resolved' : 'template')}</span>}
              <DecisionStatus status={note.status} />
              <code title={note.previous?.path}>{note.previous?.path}</code>
            </div>
            {reading ? <DocumentReader key={note.previous?.path} personal
              content={(template && rendered.data?.rendered ? rendered.data.content : note.body) || t('blank')}
              filenames={blocked || note.trash ? [] : siblings.map(n => n.name)} onSelect={followReference} />
              : <textarea value={note.body} aria-label={t('body')} placeholder={t('prompt.' + note.subject)}
              onChange={e => edit({ ...note, body: e.target.value })} />}
          </div>
          <footer><span>Markdown · {t('count', { count: Array.from(note.body).length })}</span><span>{!locked && t('autosave')}</span></footer>
        </> : <div className="nb-welcome">
          <AtlasIcon name="notebook" />
          <h2>{t(query.isLoading ? 'loading' : trash ? 'noTrash' : total ? 'noResults' : 'start')}</h2>
          {!trash && !query.isLoading && !query.isError && <><p>{t('intro')}</p>
            <div className="nb-start">{(subject === 'all' ? ['overview','geological','civilization'] as const : [section]).map(s =>
              <button key={s} onClick={() => newPage(s)}><strong>{group(s)}</strong><small>{t('prompt.' + s)}</small></button>)}</div></>}
        </div>}
      </section>
    </div>}
  </div>
}
