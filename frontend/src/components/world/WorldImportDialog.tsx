import { simulationCells } from '../../api/resultContract'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { projectBytes, type LocalProject } from '../../projects/elevationProject'
import { creationRules, isCreationTitle, isCreationWorldId } from '../../projects/worldCreation'
import { suggestCopy, type ImportConflict } from '../../projects/worldImport'
import { storageIssue } from '../../projects/projectStore'
import { worldOverviewPath } from '../../projects/worldRoutes'
import AtlasIcon from '../AtlasIcon'
import type { useWorldImport } from './useWorldImport'

const field = 'min-w-0 rounded-lg border border-space-border bg-space-bg px-3 py-2.5 text-sm text-gray-100 focus:border-neon-cyan focus:outline-none'

function ProjectPreview({ project, id, incoming, published, stale }: {
  project: LocalProject | null; id: string; incoming?: boolean; published?: boolean; stale: boolean
}) {
  const { t, i18n } = useTranslation('worlds', { keyPrefix: 'importPreview' })
  const build = project?.build
  const cells = build && simulationCells(Object.values(build.maps)[0])
  const bytes = project ? projectBytes(project) : 0
  const amount = new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 1 })
    .format(bytes < 1e6 ? bytes / 1000 : bytes / 1e6)
  const saved = build && new Date(build.savedAt).toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'short' })
  return <section className={'min-w-0 rounded-lg border p-3 text-xs leading-5 ' +
    (incoming ? 'border-neon-cyan/30 bg-neon-cyan/5' : 'border-space-border bg-space-bg/50')}>
    <div className="flex flex-wrap items-center justify-between gap-x-1">
      <span className={'flex items-center gap-1.5 font-semibold ' + (incoming ? 'text-neon-cyan' : 'text-gray-300')}>
        <AtlasIcon name={incoming ? 'import' : 'lock'} className="size-3.5" />
        {t(incoming ? 'incoming' : published ? 'published' : 'existing')}
      </span>
      {project && <span className="text-space-muted">{amount} {bytes < 1e6 ? 'KB' : 'MB'}</span>}
    </div>
    <h3 className="my-1 break-words text-base font-semibold text-gray-100">{project?.name ?? id}</h3>
    <div className="text-space-muted">
      {build ? <>
        <p>{t('grid', { cells: cells?.toLocaleString(i18n.language) })}</p>
        <p>{t('built', { time: saved })}</p>
        {stale && <p className="text-amber-200">{t('stale')}</p>}
      </> : <p>{t(project?.creationSnapshot ? 'notBuilt' : published ? 'readOnly' : 'attachments')}</p>}
      {project && <p>{t('counts', { layers: project.layers.length,
        trials: (project.climateTrials?.length ?? 0) + (project.temperatureDrafts?.length ?? 0) })}</p>}
    </div>
  </section>
}

export default function WorldImportDialog({ restore, conflict }: {
  restore: ReturnType<typeof useWorldImport>; conflict: ImportConflict
}) {
  const { t } = useTranslation('worlds')
  const heading = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const { incoming, existing, occupied, target, published } = conflict
  const merge = incoming.published
  const [copy, setCopy] = useState(() => suggestCopy(incoming, occupied, t('importPreview.suffix')))
  const busy = restore.isPending
  const taken = occupied.has(copy.id.toLowerCase()) || (restore.error?.name === 'ConstraintError' &&
    restore.variables && 'copy' in restore.variables && restore.variables.copy?.id === copy.id)
  const valid = merge || (!taken && isCreationWorldId(copy.id) && isCreationTitle(copy.name))
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    element.querySelector('h2')?.focus()
    return () => element.close()
  }, [])

  return <dialog ref={dialog} aria-labelledby={heading} onCancel={event => {
    event.preventDefault()
    restore.cancel()
  }} className="m-auto max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-xl overflow-y-auto rounded-xl border border-space-border bg-space-panel p-4 text-sm text-gray-200 shadow-2xl backdrop:bg-black/65 sm:p-6">
    <form className="space-y-4" onSubmit={event => {
      event.preventDefault()
      if (valid && !busy) restore.mutate(merge ? {} : { copy })
    }}>
      <header>
        <h2 id={heading} tabIndex={-1} className="text-lg font-semibold text-gray-100 !outline-none">
          {t(merge ? 'importPreview.mergeTitle' : 'importPreview.title')}
        </h2>
        <p className="mt-1 break-words leading-relaxed text-space-muted">
          {t(merge ? 'importPreview.mergeHelp' : 'importPreview.help', { id: incoming.id })}
        </p>
      </header>
      <div className="grid grid-cols-2 gap-2 sm:gap-3">
        <ProjectPreview project={existing} id={target} published={published} stale={conflict.existingStale} />
        <ProjectPreview project={incoming} id={incoming.id} incoming stale={conflict.incomingStale} />
      </div>
      {!merge && <fieldset disabled={busy} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 content-start gap-1.5">
          {t('importPreview.name')}
          <input className={field} required autoComplete="off" value={copy.name}
            onChange={event => setCopy({ ...copy, name: event.target.value })} />
          {!isCreationTitle(copy.name) && <span className="text-xs text-amber-200">
            {t('creation.titleError', { max: creationRules.titleMaxLength })}</span>}
        </label>
        <label className="grid min-w-0 content-start gap-1.5">
          {t('importPreview.id')}
          <input className={field + ' font-mono'} required autoComplete="off" spellCheck={false} autoCapitalize="none"
            value={copy.id} onChange={event => setCopy({ ...copy, id: event.target.value })} />
          {(!isCreationWorldId(copy.id) || taken) && <span role="alert" className="text-xs leading-5 text-amber-200">
            {t(taken ? 'importPreview.taken' : 'creation.idError')}</span>}
        </label>
      </fieldset>}
      {restore.error && (merge || restore.error.name !== 'ConstraintError') && <p role="alert" className="text-space-error">
        {t(storageIssue(restore.error) ?? 'importPreview.failed')}
      </p>}
      <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-space-border pt-4">
        {!merge && !busy && <Link className="atlas-text-action mr-auto" to={worldOverviewPath(target)}>
          {t('importPreview.open')}
        </Link>}
        <button type="button" className="atlas-tool-button" disabled={busy} onClick={restore.cancel}>
          {t('action.cancel')}
        </button>
        <button className="atlas-primary" disabled={!valid || busy} type="submit">
          {t(busy ? 'worldData.saving' : merge ? 'importPreview.merge' : 'importPreview.save')}
        </button>
      </footer>
    </form>
  </dialog>
}
