import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import { busy, useBrowserBuild } from '../../projects/browserBuildTask'
import AtlasIcon from '../AtlasIcon'
import ParameterLab from '../map/ParameterLab'
import { ParameterNote } from './ParameterFields'
import WorldParametersPanel from './WorldParametersPanel'
import { WorldWorkspacePane } from './WorldWorkspacePane'
import { worldParametersPanelId, type WorldParameterSection } from './worldParameterWorkspace'

const sectionIcons = { astronomy: 'orbit', terrain: 'terrain', climate: 'climate' } as const

export function WorldParameterEditor({ world, branch, planet, scopeKey, open, section, locked, hasDrafts, selectSection, close, reportDraft }: {
  world: string
  branch: string | null
  planet: string | null
  scopeKey: string
  open: boolean
  section: WorldParameterSection
  locked: boolean
  hasDrafts: boolean
  selectSection: (section: WorldParameterSection) => void
  close: () => void
  reportDraft: (key: string, count: number) => void
}) {
  const { t } = useTranslation('worlds')
  const [visited, setVisited] = useState(false)
  const [saveHost, setSaveHost] = useState<HTMLDivElement | null>(null)
  useEffect(() => { if (open) setVisited(true) }, [open])
  const loaded = open || visited || hasDrafts
  const browser = isStaticMode()
  const building = useBrowserBuild(({ task }) => task?.job.world === world && busy(task))
  const lockNotice = (building || locked) && <ParameterNote icon="lock" warning>
    {t(building ? 'browserBuild.locked' : 'parameters.trialLocked')}
  </ParameterNote>
  return <WorldWorkspacePane id={worldParametersPanelId} title={<>
    <AtlasIcon name="sliders" className="size-5 text-neon-cyan" />{t('parameters.edit')}
  </>} open={open} close={close}
    actions={<div ref={setSaveHost} />} side="left" compact>
    <div role="group" aria-label={t('parameters.edit')} className="atlas-segmented mx-3 grid-cols-3">
      {(['astronomy', 'terrain', 'climate'] as const).map(item => <button key={item} type="button"
        aria-pressed={item === section} onClick={() => selectSection(item)}
        className="atlas-segment justify-center hover:bg-space-surface aria-pressed:bg-space-active aria-pressed:font-semibold aria-pressed:text-neon-cyan">
        <AtlasIcon name={sectionIcons[item]} className="size-4 shrink-0" />
        {t(`parameters.editorSection.${item}`)}
      </button>)}
    </div>
    <div hidden={section === 'terrain' || (browser && section === 'climate')} className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
      {lockNotice}
      {loaded && (browser
        ? <WorldParametersPanel world={world} branch={branch} section="astronomy" workspaceKey={scopeKey} reportDraft={reportDraft} locked={locked || building}
            saveHost={section === 'astronomy' ? saveHost : null} />
        : planet ? <ParameterLab key={planet} world={world} branch={branch} planet={planet}
            section={section === 'climate' ? 'climate' : 'astronomy'}
            workspaceKey={scopeKey} locked={locked || building} onDraftCount={(id, count) => reportDraft(`planet:${id}`, count)}
            saveHost={section !== 'terrain' ? saveHost : null} />
          : <p role="status" className="text-sm text-gray-300">{t('parameters.noPlanet')}</p>)}
    </div>
    <div hidden={section !== 'terrain'} className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
      {lockNotice}
      {loaded && <WorldParametersPanel world={world} branch={branch} section="terrain" workspaceKey={scopeKey} reportDraft={reportDraft}
        locked={locked || building} saveHost={section === 'terrain' ? saveHost : null} />}
    </div>
    {browser && section === 'climate' && <div className="min-h-0 space-y-3 overflow-auto p-3">
      {lockNotice}
      <ParameterNote icon="flask">{t('parameters.browserClimate')}</ParameterNote>
    </div>}
  </WorldWorkspacePane>
}
