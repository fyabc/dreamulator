import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useLocation, useNavigate } from 'react-router-dom'
import AtlasIcon from '../AtlasIcon'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { worldBranchesKey } from '../../api/worldBranches'
import { listProjects, projectsKey, worldOverviewPath } from '../../projects/projectStore'
import type { WorldScope } from './useWorldScope'
import { WorldBranchDialog } from './WorldBranchDialog'
import type { WorkspaceDraft } from './worldParameterWorkspace'

const controlClass = 'atlas-field w-full truncate bg-space-panel px-2 text-[13px] md:min-h-7'

/** Target for map-level controls portalled into the global world/branch bar. */
export const WORLD_CONTEXT_CONTROLS_ID = 'world-context-controls'

export default function WorldContext({ scope, className = '', draftCount = 0, onEditDraft,
  planet = null, drafts = [], onBranchDraftSaved, activeTrials = false }: {
  scope: WorldScope
  className?: string
  draftCount?: number
  onEditDraft?: () => void
  planet?: string | null
  drafts?: readonly WorkspaceDraft[]
  onBranchDraftSaved?: (draft: WorkspaceDraft) => void
  activeTrials?: boolean
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const [branchDialog, setBranchDialog] = useState(false)
  const branchTrigger = useRef<HTMLButtonElement>(null)
  const catalog = useQuery({ queryKey: ['worlds'], queryFn: api.listWorlds })
  const projects = useQuery({ queryKey: projectsKey, queryFn: listProjects, enabled: isStaticMode(), retry: false })
  const branches = useQuery({ queryKey: worldBranchesKey(scope.id), queryFn: () => api.listBranches(scope.id),
    enabled: !scope.browserWorld || !!scope.browserWorld.creationSnapshot, retry: false })
  // Keep the row at its control height until the directory tells us whether
  // the world and branch names need to become selects.
  const pendingControls = catalog.isLoading || projects.isLoading || branches.isLoading
  const worlds = new Map<string, string>(catalog.data?.map(id => [id, id]))
  for (const project of projects.data ?? []) {
    if (!project.published && !worlds.has(project.id)) worlds.set(project.id, project.name)
  }
  worlds.set(scope.id, scope.name)
  const branchName = scope.branch ?? t('context.base')
  const branchOptions = new Map((branches.data ?? []).map(item => [item.name, item.description]))
  const unlisted = scope.branch && !branchOptions.has(scope.branch) ? scope.branch : null

  const changeBranch = (branch: string, created = false) => {
    const next = new URLSearchParams(search)
    let target = pathname
    const overview = worldOverviewPath(scope.id)
    if (created && scope.browserWorld) {
      navigate(overview + '?' + new URLSearchParams({ branch }))
      return
    }
    if (pathname === '/packs' && (next.has('project') || !next.has('world') || !next.has('window'))) {
      navigate(`${overview}${branch ? `?${new URLSearchParams({ branch })}` : ''}`)
      return
    }
    if (pathname.startsWith(`${overview}/civmap`)) {
      navigate(`${overview}/civmap${branch ? `/${encodeURIComponent(branch)}` : ''}`)
      return
    }
    if (pathname.startsWith(`${overview}/sky`)) {
      target = `${overview}/sky`
      next.delete('from')
    }
    for (const key of ['draft', 'climateResult', 'trial', 'pack', 'doc', 'layer', 'focus']) next.delete(key)
    if (created) {
      next.set('result', 'official')
      next.delete('trialEngine')
    }
    if (branch) next.set('branch', branch)
    else next.delete('branch')
    navigate({ pathname: target, search: next.toString() })
  }

  return <div role="group" aria-label={t('context.label')} data-world-context
    className={`flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] ${className}`}>
    <div className={`flex min-w-0 max-w-full items-center gap-2 ${pendingControls ? 'min-h-11 md:min-h-7' : ''}`}>
      <label className="flex min-w-0 items-center gap-1.5" title={scope.name}>
        <span className="hidden shrink-0 text-slate-400 sm:inline">{t('context.world')}</span>
        {worlds.size > 1 ? <select aria-label={t('context.switchWorld')} className={controlClass}
          value={scope.id} onChange={event => navigate(worldOverviewPath(event.target.value))}>
          {[...worlds].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select> : <strong className="truncate font-semibold text-slate-100">{scope.name}</strong>}
      </label>
      {(!scope.browserWorld || scope.browserWorld.creationSnapshot) && <>
        <span aria-hidden="true" className="h-3 shrink-0 border-l border-space-border" />
        <label data-tutorial-anchor="branchContext" className="flex min-w-0 items-center gap-1.5" title={scope.branch ? branchOptions.get(scope.branch) || branchName : branchName}>
          <span className="hidden shrink-0 text-slate-400 sm:inline">{t('context.branch')}</span>
          {(branchOptions.size > 0 || unlisted) ? <select aria-label={t('context.switchBranch')} className={controlClass}
            value={scope.branch ?? ''} onChange={event => changeBranch(event.target.value)}>
            {unlisted && <option disabled value={unlisted}>{branches.isSuccess
              ? t('worlds:link.branch', { branch: scope.branch }) : branchName}</option>}
            <option value="">{t('context.base')}</option>
            {[...branchOptions.keys()].map(name => <option key={name} value={name}>{name}</option>)}
          </select> : <span className="truncate text-slate-200">{branchName}</span>}
        </label>
        {(!isStaticMode() || (scope.browserWorld?.creationSnapshot && scope.id !== 'earth')) && <button ref={branchTrigger} type="button" data-tutorial-anchor="branchSave"
          className="atlas-tool-button atlas-lab-button shrink-0 whitespace-nowrap md:min-h-7"
          title={t('context.saveAsBranch')} onClick={() => setBranchDialog(true)}>
          <AtlasIcon name="branch" className="hidden size-4" />
          <span>{t('context.saveAsBranch')}</span>
        </button>}
      </>}
      {draftCount > 0 && <button type="button" data-testid="workspace-dirty"
        onClick={onEditDraft}
        className="shrink-0 whitespace-nowrap rounded px-1.5 py-1 font-medium leading-5 text-amber-200 hover:bg-space-surface focus-visible:outline focus-visible:outline-neon-cyan">
        {t('worlds:parameters.unsaved', { count: draftCount })}
      </button>}
    </div>
    <div id={WORLD_CONTEXT_CONTROLS_ID} className="ml-auto min-w-0 max-w-full empty:hidden" />
    {branchDialog && <WorldBranchDialog world={scope.id} parent={scope.branch} planet={planet}
      activeTrials={activeTrials}
      drafts={drafts} onDraftSaved={onBranchDraftSaved} onCreated={name => changeBranch(name, true)}
      onClose={() => {
        setBranchDialog(false)
        branchTrigger.current?.focus()
      }} />}
  </div>
}
