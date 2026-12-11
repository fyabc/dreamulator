import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import ParameterLab from '../map/ParameterLab'
import WorldParametersPanel from './WorldParametersPanel'
import { WorldWorkspacePane } from './WorldWorkspacePane'
import { worldParametersPanelId, type WorldParameterSection } from './worldParameterWorkspace'

export function WorldParameterEditor({ world, branch, planet, scopeKey, open, section, locked, selectSection, close, reportDraft }: {
  world: string
  branch: string | null
  planet: string | null
  scopeKey: string
  open: boolean
  section: WorldParameterSection
  locked: boolean
  selectSection: (section: WorldParameterSection) => void
  close: () => void
  reportDraft: (key: string, count: number) => void
}) {
  const { t } = useTranslation('worlds')
  const [visited, setVisited] = useState(false)
  useEffect(() => { if (open) setVisited(true) }, [open])
  return <WorldWorkspacePane id={worldParametersPanelId} title={t('parameters.edit')} open={open} close={close} side="left" compact>
    <div role="group" aria-label={t('parameters.edit')} className="grid shrink-0 grid-cols-3 gap-0.5 border-b border-space-border bg-space-bg p-1">
      {(['astronomy', 'terrain', 'climate'] as const).map(item => <button key={item} type="button"
        aria-pressed={item === section} onClick={() => selectSection(item)}
        className={`atlas-workspace-control rounded px-1 focus-visible:outline focus-visible:outline-neon-cyan ${
          item === section ? 'bg-space-surface font-semibold text-neon-cyan' : 'text-gray-300 hover:bg-space-surface'}`}>
        {t(`parameters.editorSection.${item}`)}
      </button>)}
    </div>
    {locked && <p role="status" className="shrink-0 border-b border-space-border px-3 py-2 text-xs text-amber-200">
      {t('parameters.trialLocked')}
    </p>}
    <div hidden={section !== 'astronomy'} className="min-h-0 flex-1 overflow-auto p-3">
      {(open || visited) && (isStaticMode()
        ? <WorldParametersPanel world={world} branch={branch} section="astronomy" workspaceKey={scopeKey} reportDraft={reportDraft} locked={locked} />
        : planet ? <ParameterLab key={planet} world={world} branch={branch} planet={planet}
            workspaceKey={scopeKey} locked={locked} onDraftCount={(id, count) => reportDraft(`planet:${id}`, count)} />
          : <p role="status" className="text-sm text-gray-300">{t('parameters.noPlanet')}</p>)}
    </div>
    <div hidden={section !== 'terrain'} className="min-h-0 flex-1 overflow-auto p-3">
      {(open || visited) && <WorldParametersPanel world={world} branch={branch} section="terrain" workspaceKey={scopeKey} reportDraft={reportDraft} locked={locked} />}
    </div>
    <div hidden={section !== 'climate'} className="min-h-0 flex-1 overflow-auto p-3">
      {(open || visited) && (isStaticMode()
        ? <p className="text-xs text-gray-300">{t('parameters.browserClimate')}</p>
        : planet ? <ParameterLab key={planet} world={world} branch={branch} planet={planet} scope="climate"
            workspaceKey={scopeKey} locked={locked} onDraftCount={(id, count) => reportDraft(`formal-climate:${id}`, count)} />
          : <p role="status" className="text-sm text-gray-300">{t('parameters.climateNeedsPlanet')}</p>)}
    </div>
  </WorldWorkspacePane>
}
