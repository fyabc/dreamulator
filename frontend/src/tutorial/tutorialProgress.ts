import type { ExportLayer } from '../viewers/map/mapExport'
import type { TopicExample } from './topicExample'
import { create } from 'zustand'
import { isStaticMode } from '../api/mode'
import {
  isTopicTour,
  topicStep,
  topicStepHintKey,
  topicStepMatches,
  topicStepRoute,
  topicTourDef,
  type TopicTour,
  type TutorialFlow,
  type TutorialTour,
} from './tutorialTopics'

export const tutorialStartPath = '/new-world?start=heightmap'
export const previewAnchors = ['samplePreview', 'outlinePreview', 'preview']
const storageKey = `dreamulator-workflow-tutorial-v2:${isStaticMode() ? 'browser' : 'local'}`
const workflowSteps = ['source', 'build', 'map', 'explore', 'export', 'backup', 'done'] as const
const suspendedKey = storageKey + ':paused-workflow'

export type TutorialProgress = {
  flow: TutorialFlow
  tour?: TutorialTour
  step: string
  world?: string
  planet?: string
  branch?: string
  buildId?: string
  backup?: 'requested' | 'ready'
  layers?: 'downloaded' | 'skipped'
  pendingZip?: { ids: readonly ExportLayer[]; width: number }
  muted?: boolean
  launch?: boolean
}

type Milestone =
  | { type: 'imported'; world: string }
  | { type: 'built'; world: string; branch?: string | null; id: string }
  | { type: 'zipRequested'; ids: readonly ExportLayer[]; width: number; world: string; planet: string; branch: string | null; buildId?: string }
  | { type: 'backupRequested'; world: string; branch?: string | null; buildId?: string }

export interface TutorialGuide {
  tour?: TutorialTour
  active: boolean
  to: string
  anchors: string[]
  chapter?: number
  hintKey?: string
  titleKey?: string
  stepIndex?: number
  stepCount?: number
  stepId?: string
}

const sameBranch = (left: string | null | undefined, right: string | null | undefined) =>
  (left ?? null) === (right ?? null)
const isWorkflow = (progress: TutorialProgress) => !progress.tour || progress.tour === 'workflow'

// A download link can only report a request. Only the user can confirm receipt.
export function confirmDownload(progress: TutorialProgress, file: 'layers' | 'backup'): TutorialProgress {
  if (!isWorkflow(progress)) return progress
  if (file === 'layers' && progress.step === 'export' && progress.pendingZip) {
    return { ...progress, pendingZip: undefined, layers: 'downloaded', step: 'backup' }
  }
  if (file === 'backup' && progress.step === 'backup' && progress.backup === 'requested') {
    return { ...progress, backup: 'ready', step: 'done' }
  }
  return progress
}

export function advanceWorkflow(progress: TutorialProgress): TutorialProgress {
  if (!isWorkflow(progress)) return progress
  if (progress.step === 'explore') return { ...progress, step: 'export' }
  if (progress.step === 'export') return { ...progress, pendingZip: undefined, layers: 'skipped', step: 'backup' }
  return progress
}

export function markMilestone(progress: TutorialProgress, event: Milestone): TutorialProgress {
  if (!isWorkflow(progress) || progress.step === 'done') return progress
  if (event.type === 'imported') {
    return progress.step === 'source' ? { ...progress, world: event.world, step: 'build' } : progress
  }
  if (event.world !== progress.world || !sameBranch(event.branch, progress.branch)) return progress
  if (event.type === 'built') {
    if (progress.buildId === event.id) return progress
    // A new successful build invalidates downloads of the previous one.
    return { flow: progress.flow, world: event.world, step: 'map', muted: progress.muted, buildId: event.id }
  }
  if (progress.step === 'build' || progress.step === 'source' || event.buildId !== progress.buildId) return progress
  if (event.type === 'zipRequested') {
    if (progress.planet && progress.planet !== event.planet) return progress
    if (progress.layers === 'downloaded' || event.ids.length < 2) return progress
    return { ...progress, step: 'export', planet: event.planet, layers: undefined,
      pendingZip: { ids: event.ids, width: event.width } }
  }
  return { ...progress, backup: 'requested' }
}

function scope(progress: TutorialProgress, pathname: string, search: string) {
  const query = new URLSearchParams(search)
  const world = `/worlds/${encodeURIComponent(progress.world ?? '')}`
  const parts = pathname.split('/')
  const matches = !!progress.world && sameBranch(query.get('branch'), progress.branch)
  const map = matches && parts.length === 5 && `/${parts[1]}/${parts[2]}` === world &&
    (parts[3] === 'map' || parts[3] === 'globe') && query.get('creation') !== '1' &&
    (!progress.planet || parts[4] === progress.planet)
  return { query, world, detail: matches && pathname === world, planet: map ? parts[4] : null }
}

export function observeTutorialRoute(progress: TutorialProgress, pathname: string, search: string,
  example?: TopicExample, previousPath?: string): TutorialProgress {
  // Following "View region" manually should be equivalent to choosing Next.
  // Ignore the old location while Previous is still navigating away from /packs.
  if (progress.tour === 'refinement' && progress.step === 'selection' && !progress.muted &&
    example?.place && previousPath !== pathname && pathname === '/packs') {
    const next = stepTopicTour(progress, 1)
    if (guideForRoute(next, pathname, search, example).active) return next
  }
  if (!isWorkflow(progress) || progress.step !== 'map') return progress
  const { planet } = scope(progress, pathname, search)
  return planet ? { ...progress, planet, step: 'explore' } : progress
}

function topicGuideForRoute(
  progress: TutorialProgress,
  tour: TopicTour,
  pathname: string,
  search: string,
  example?: TopicExample,
): TutorialGuide {
  const definition = topicTourDef(tour, example)
  const titleKey = `topics.${tour}.title`
  if (progress.step === 'done') {
    const last = definition.steps[definition.steps.length - 1]
    return {
      tour, active: true, to: topicStepRoute(last), anchors: [], hintKey: 'topics.complete', titleKey,
      stepIndex: definition.steps.length - 1, stepCount: definition.steps.length, stepId: 'done',
    }
  }
  const found = definition.steps.findIndex(step => step.id === progress.step)
  const index = found >= 0 ? found : 0
  const target = definition.steps[index]
  // Keep the chosen projection when following the map tutorial.
  const step = target.path.includes('/globe/') && pathname === target.path.replace('/globe/', '/map/')
    ? { ...target, path: pathname } : target
  return {
    tour,
    active: topicStepMatches(step, pathname, search),
    to: topicStepRoute(step),
    anchors: [...step.anchors],
    hintKey: topicStepHintKey(step, progress.flow),
    titleKey,
    stepIndex: index,
    stepCount: definition.steps.length,
    stepId: step.id,
  }
}

export function guideForRoute(progress: TutorialProgress, pathname: string, search: string, example?: TopicExample): TutorialGuide {
  const topic = progress.tour && progress.tour !== 'workflow' ? progress.tour : null
  if (topic) return topicGuideForRoute(progress, topic, pathname, search, example)
  const { query, world, detail, planet } = scope(progress, pathname, search)
  const tab = query.get('tab')
  const overview = detail && (!tab || tab === 'overview' || tab === 'parameters')
  const map = `${world}/globe/${progress.planet ?? 'planet_terra'}`
  switch (progress.step) {
    case 'source': return { active: pathname === '/new-world' && query.get('start') === 'heightmap',
      to: tutorialStartPath, anchors: [...previewAnchors, 'configure', 'upload'], chapter: 1 }
    case 'build': return { active: overview, to: world,
      anchors: ['building', 'browserBuilding', 'browserBuild', 'build'], chapter: 2 }
    case 'map': return { active: detail, to: world, anchors: ['browserMap', 'map'], chapter: 3 }
    case 'explore': return { active: !!planet, to: map, chapter: 3,
      anchors: ['layer-temperature', 'layer-group-climate', 'openLayers', 'parameters', 'parametersMenu'] }
    case 'export': return { active: !!planet, to: map, chapter: 4, anchors: ['exportMap', 'mapTools'] }
    case 'backup': return { active: detail && tab === 'data', to: world + '?tab=data',
      anchors: ['browserBackup', 'snapshot'], chapter: 5 }
    case 'done': return { active: true, to: world, anchors: [], chapter: 5 }
    default: return { active: false, to: tutorialStartPath, anchors: [], chapter: 1 }
  }
}

export function tutorialFlow(): TutorialFlow {
  return isStaticMode() ? 'browser' : 'local'
}

export function startTopicTour(tour: TopicTour, flow: TutorialFlow = tutorialFlow()): TutorialProgress {
  const definition = topicTourDef(tour)
  return { flow, tour, step: definition.steps[0].id, world: definition.world, planet: definition.planet }
}

export function stepTopicTour(progress: TutorialProgress, delta: -1 | 1): TutorialProgress {
  const topic = progress.tour && progress.tour !== 'workflow' ? progress.tour : null
  if (!topic) return progress
  const definition = topicTourDef(topic)
  if (progress.step === 'done') return progress
  const found = definition.steps.findIndex(step => step.id === progress.step)
  const index = found >= 0 ? found : 0
  const next = index + delta
  if (next < 0) return progress
  if (next >= definition.steps.length) return { ...progress, step: 'done', muted: false }
  return { ...progress, step: definition.steps[next].id, muted: false }
}

export function migrateWorkflow(saved: TutorialProgress): TutorialProgress | null {
  if (saved.step === 'parameters') return { flow: saved.flow, step: 'build', world: saved.world }
  if (['temperature', 'monthly', 'climate', 'region', 'refine', 'backup'].includes(saved.step) && !saved.layers) {
    // Retain the imported world. Do not infer a ZIP download from an old refinement.
    return { flow: saved.flow, world: saved.world, step: 'map' }
  }
  // Older sessions recorded browser backups as ready as soon as the download started.
  if (saved.backup === 'ready' && saved.step !== 'done') saved = { ...saved, backup: 'requested' }
  return workflowSteps.some(step => step === saved.step) ? saved : null
}

function readProgress(key = storageKey): TutorialProgress | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as TutorialProgress | null
    if (!saved || !['local', 'browser'].includes(saved.flow)) return null
    const tour = saved.tour ?? 'workflow'
    if (tour !== 'workflow' && !isTopicTour(tour)) return null
    if (typeof saved.step !== 'string') return null
    if (tour !== 'workflow' && saved.step !== 'done' && !topicStep(tour, saved.step)) return null
    const isId = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]+$/.test(value)
    if (tour === 'workflow') {
      if (saved.step !== 'source' && !isId(saved.world)) return null
    } else if (!isId(saved.world)) {
      return null
    }
    if (saved.planet !== undefined && !isId(saved.planet)) return null
    if (saved.branch !== undefined && !isId(saved.branch)) return null
    if (saved.buildId !== undefined && typeof saved.buildId !== 'string') return null
    if (saved.backup !== undefined && !['ready', 'requested'].includes(saved.backup)) return null
    if (saved.layers !== undefined && !['downloaded', 'skipped'].includes(saved.layers)) return null
    if (saved.pendingZip && (saved.step !== 'export' || !Array.isArray(saved.pendingZip.ids) ||
      saved.pendingZip.ids.length < 2 || !Number.isInteger(saved.pendingZip.width))) return null
    return tour === 'workflow' ? migrateWorkflow(saved) : saved
  } catch { return null }
}

type TutorialStore = {
  progress: TutorialProgress | null
  suspended: TutorialProgress | null
  update: (change: (progress: TutorialProgress | null) => TutorialProgress | null) => void
}

function saveProgress(progress: TutorialProgress | null, key = storageKey) {
  try {
    if (progress) sessionStorage.setItem(key, JSON.stringify(progress))
    else sessionStorage.removeItem(key)
  } catch { return }
}

export const useWorkflowTutorial = create<TutorialStore>((set, get) => ({
  progress: readProgress(),
  suspended: readProgress(suspendedKey),
  update: change => {
    const current = get().progress
    const next = change(current)
    if (next === current) return
    let suspended = get().suspended
    if (next && !isWorkflow(next) && current && isWorkflow(current) && current.step !== 'done') suspended = current
    const resumed = !next && suspended ? { ...suspended, muted: true } : next
    if (!resumed || isWorkflow(resumed)) suspended = null
    saveProgress(suspended, suspendedKey)
    saveProgress(resumed)
    set({ progress: resumed, suspended })
  },
}))

export function tutorialMilestone(event: Milestone) {
  const store = useWorkflowTutorial.getState()
  if (store.suspended) {
    const suspended = markMilestone(store.suspended, event)
    saveProgress(suspended, suspendedKey)
    useWorkflowTutorial.setState({ suspended })
  } else store.update(current => current && markMilestone(current, event))
}


export function tutorialBuildId() {
  const { suspended, progress } = useWorkflowTutorial.getState()
  return (suspended ?? progress)?.buildId
}
