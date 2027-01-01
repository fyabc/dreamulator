import { useQuery } from '@tanstack/react-query'
import { buildPlanKey } from '../../api/buildJobs'
import { api } from '../../api/client'
import { useSearchParams } from 'react-router-dom'
import type { SystemCatalog } from '../../api/catalogAdapter'
import BodyEditor from '../../stellar/BodyEditor'
import OrbitEditor from '../../stellar/OrbitEditor'
import StellarEditor from '../../stellar/StellarEditor'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import { busy, useBrowserBuild } from '../../projects/browserBuildTask'
import AtlasIcon from '../AtlasIcon'
import ParameterLab from '../map/ParameterLab'
import { ParameterNote } from './ParameterFields'
import WorldParametersPanel from './WorldParametersPanel'
import { WorldWorkspacePane } from './WorldWorkspacePane'
import { useWorldParameterWorkspace, worldParametersPanelId, type WorldParameterSection } from './worldParameterWorkspace'

const sectionIcons = { astronomy: 'orbit', terrain: 'terrain', climate: 'climate' } as const

export function WorldParameterEditor({ inViewer, catalog, world, branch, planet, scopeKey, open, section, locked, hasDrafts, selectSection, close, reportDraft }: {
  inViewer: boolean
  catalog?: SystemCatalog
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
  const [search, setSearch] = useSearchParams()
  const focusKey = inViewer ? 'focus' : 'editStar'
  const focus = search.get(focusKey)
  const stellar = section === 'astronomy' && (inViewer ? !!catalog?.stars?.some(star => star.id === focus) : focus !== null)
  const physical = section === 'astronomy' && !stellar && search.has('editBody')
  const orbital = !physical && section === 'astronomy' && !stellar && search.has('editOrbit')
  const orbitTarget = inViewer && !catalog?.orbits?.some(o => o.body_id === planet) ? catalog?.orbits?.[0]?.body_id : planet
  const target = inViewer ? orbitTarget : search.get('editBody') || search.get('editOrbit') || orbitTarget
  const select = (id: string | null, mode?: 'orbit' | 'body') => {
    setSearch(current => {
      const next = new URLSearchParams(current)
      next.delete('editOrbit')
      next.delete('editBody')
      if (mode) next.set(mode === 'orbit' ? 'editOrbit' : 'editBody', id ?? '')
      if (mode && !inViewer) next.delete('editStar')
      else if (id !== null) next.set(focusKey, id)
      else next.delete(focusKey)
      return next
    }, { replace: true })
  }
  const [visited, setVisited] = useState(false)
  const [saveHost, setSaveHost] = useState<HTMLDivElement | null>(null)
  useEffect(() => { if (open) setVisited(true) }, [open])
  const loaded = open || visited || hasDrafts
  const labOpen = useWorldParameterWorkspace()?.climateLab.open
  const browser = isStaticMode()
  const building = useBrowserBuild(({ task }) => task?.job.world === world && busy(task))
  const plan = useQuery({
    queryKey: buildPlanKey(world, branch),
    queryFn: () => api.getBuildPlan(world, branch),
    enabled: open, staleTime: 10_000, retry: false,
  })
  const pinned = !!plan.data?.build_origin?.pinned_layers?.length
  const lockNotice = (building || locked) ? <ParameterNote icon="lock" warning>
    {t(building ? 'browserBuild.locked' : 'parameters.trialLocked')}
  </ParameterNote> : pinned && <ParameterNote icon="lock">
    {t('reuse.parameterHelp')}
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
    <div hidden={section === 'terrain'} className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
      {lockNotice}
      {section === 'astronomy' && <div className="flex flex-wrap justify-between gap-1 border-b border-space-border">
        {(['planet', 'body', 'orbit', 'star'] as const).map(tab => <button key={tab} type="button"
          aria-pressed={tab === (stellar ? 'star' : physical ? 'body' : orbital ? 'orbit' : 'planet')}
          disabled={inViewer && (tab === 'star' ? !catalog?.stars?.length : tab !== 'planet' && !catalog?.orbits?.length)}
          onClick={() => tab === 'body' || tab === 'orbit' ? select(target ?? null, tab)
            : select(tab === 'star' ? catalog?.stars?.[0]?.id ?? '' : inViewer ? planet : null)}
          className="border-b-2 border-transparent px-1 pb-2 text-sm text-space-muted aria-pressed:border-neon-cyan aria-pressed:text-neon-cyan">
          {t(tab === 'body' ? 'bodyEditor.title' : tab === 'orbit' ? 'orbitEditor.title' : 'starEditor.' + tab)}</button>)}
      </div>}
      {stellar && open && <StellarEditor {...{world, branch, scopeKey, focus, select, inViewer, catalog, saveHost, reportDraft}} locked={locked || building} />}
      {orbital && open && <OrbitEditor {...{world, branch, scopeKey, inViewer, catalog, saveHost, reportDraft}}
        focus={inViewer ? focus : search.get('editOrbit')} select={id => select(id, 'orbit')} locked={locked || building} />}
      {physical && open && <BodyEditor {...{world, branch, scopeKey, inViewer, catalog, saveHost, reportDraft}}
        focus={inViewer ? focus : search.get('editBody')} select={id => select(id, 'body')} locked={locked || building} />}
      <div hidden={stellar || orbital || physical}>
      {(loaded || labOpen) && (browser || planet ? <ParameterLab key={browser ? world : planet} world={world} branch={branch} planet={browser ? null : planet} selectedBody={inViewer ? planet : null}
            section={section === 'climate' ? 'climate' : 'astronomy'}
            workspaceKey={scopeKey} locked={locked || building} onDraftCount={(id, count) => reportDraft(browser ? 'browser-planet' : `planet:${id}`, count)}
            saveHost={section !== 'terrain' && !stellar && !orbital && !physical ? saveHost : null} />
          : <p role="status" className="text-sm text-gray-300">{t('parameters.noPlanet')}</p>)}
      </div>
    </div>
    <div hidden={section !== 'terrain'} className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
      {lockNotice}
      {loaded && <WorldParametersPanel world={world} branch={branch} workspaceKey={scopeKey} reportDraft={reportDraft}
        locked={locked || building} saveHost={section === 'terrain' ? saveHost : null} />}
    </div>
  </WorldWorkspacePane>
}
