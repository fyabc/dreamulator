export type TutorialFlow = 'local' | 'browser'

export const TOPIC_TOURS = ['settlements', 'layers', 'branches', 'refinement', 'explorer'] as const
export type TopicTour = typeof TOPIC_TOURS[number]
export type TutorialTour = 'workflow' | TopicTour

export interface TopicStepDef {
  id: string
  path: string
  query?: Readonly<Record<string, string>>
  anchors: readonly string[]
  /** URL parameters the app may rewrite without leaving this step. */
  ignoreQuery?: readonly string[]
  hintKey: string
  /** Copy for the browser/static flow when the local text does not apply. */
  hintBrowserKey?: string
}

export interface TopicTourDef {
  id: TopicTour
  world: string
  planet: string
  steps: readonly TopicStepDef[]
}

const demoMap = '/worlds/demo/globe/satellite_demo'
const demoSettlement = '124018'
const demoRegionQuery = { world: 'demo', planet: 'satellite_demo', window: '0,0,60' } as const

export const TOPIC_TOUR_DEFS: Record<TopicTour, TopicTourDef> = {
  settlements: {
    id: 'settlements',
    world: 'demo',
    planet: 'satellite_demo',
    steps: [
      {
        id: 'layer',
        path: demoMap,
        query: { layer: 'settlements' },
        ignoreQuery: ['layer'],
        anchors: ['layer-settlements', 'layerPanel', 'openLayers'],
        hintKey: 'topics.settlements.steps.layer',
      },
      {
        id: 'filters',
        path: demoMap,
        query: { layer: 'settlements' },
        ignoreQuery: ['layer'],
        anchors: ['settlementControls', 'layer-group-civilization', 'openLayers'],
        hintKey: 'topics.settlements.steps.filters',
      },
      {
        id: 'deepLink',
        path: demoMap,
        query: { layer: 'settlements', settlement: demoSettlement },
        ignoreQuery: ['layer'],
        anchors: ['settlementInspector', 'inspector', 'cellDetails'],
        hintKey: 'topics.settlements.steps.deepLink',
      },
    ],
  },
  layers: {
    id: 'layers',
    world: 'demo',
    planet: 'satellite_demo',
    steps: [
      {
        id: 'panel',
        path: demoMap,
        query: { layer: 'terrain' },
        anchors: ['openLayers', 'layerPanel'],
        hintKey: 'topics.layers.steps.panel',
      },
      {
        id: 'switch',
        path: demoMap,
        query: { layer: 'koppen' },
        anchors: ['layer-koppen', 'layer-group-climate', 'openLayers', 'switchView'],
        hintKey: 'topics.layers.steps.switch',
      },
      {
        id: 'inspector',
        path: demoMap,
        query: { layer: 'temperature' },
        anchors: ['inspector', 'cellDetails'],
        hintKey: 'topics.layers.steps.inspector',
      },
      {
        id: 'time',
        path: demoMap,
        query: { layer: 'temperature' },
        anchors: ['monthly', 'cellDetails'],
        hintKey: 'topics.layers.steps.time',
      },
    ],
  },
  branches: {
    id: 'branches',
    world: 'demo',
    planet: 'satellite_demo',
    steps: [
      {
        id: 'context',
        path: '/worlds/demo',
        anchors: ['branchContext'],
        hintKey: 'topics.branches.steps.context',
      },
      {
        id: 'parameters',
        path: '/worlds/demo',
        query: { tab: 'parameters' },
        anchors: ['parameters', 'parameterFields'],
        hintKey: 'topics.branches.steps.parameters',
      },
      {
        id: 'saveAsBranch',
        path: '/worlds/demo',
        query: { tab: 'parameters' },
        anchors: ['branchSave', 'branchContext'],
        hintKey: 'topics.branches.steps.saveAsBranch',
        hintBrowserKey: 'topics.branches.steps.saveAsBranchBrowser',
      },
      {
        id: 'existingBranch',
        path: '/worlds/earth',
        query: { branch: 'climate-dev', tab: 'parameters' },
        anchors: ['branchContext', 'parameters', 'parameterFields'],
        hintKey: 'topics.branches.steps.existingBranch',
        hintBrowserKey: 'topics.branches.steps.existingBranchBrowser',
      },
    ],
  },
  refinement: {
    id: 'refinement',
    world: 'demo',
    planet: 'satellite_demo',
    steps: [
      {
        id: 'selection',
        path: demoMap,
        query: { window: '0,0,60' },
        anchors: ['region', 'regionPreset', 'regionForm', 'regionOpen'],
        hintKey: 'topics.refinement.steps.selection',
      },
      {
        id: 'open',
        path: '/packs',
        query: demoRegionQuery,
        anchors: ['tierSwitch', 'regionTools'],
        hintKey: 'topics.refinement.steps.open',
      },
      {
        id: 'refine',
        path: '/packs',
        query: demoRegionQuery,
        anchors: ['refine', 'refineRun', 'browserRefine', 'browserRefineRun'],
        hintKey: 'topics.refinement.steps.refine',
      },
      {
        id: 'repo',
        path: '/packs',
        query: demoRegionQuery,
        anchors: ['regionMore', 'repoOpen', 'repoPanel'],
        hintKey: 'topics.refinement.steps.repo',
      },
    ],
  },
  explorer: {
    id: 'explorer',
    world: 'demo',
    planet: 'satellite_demo',
    steps: [
      {
        id: 'explore',
        path: '/worlds/demo/explore/satellite_demo',
        query: { world: 'demo', planet: 'satellite_demo', radius: '6817' },
        anchors: ['exploreRegime', 'exploreTools'],
        hintKey: 'topics.explorer.steps.explore',
      },
      {
        id: 'exploreTools',
        path: '/worlds/demo/explore/satellite_demo',
        query: { world: 'demo', planet: 'satellite_demo', radius: '6817' },
        anchors: ['exploreRepo', 'explorePlaceInfo', 'exploreTime', 'exploreTools'],
        hintKey: 'topics.explorer.steps.exploreTools',
      },
      {
        id: 'sky',
        path: '/worlds/demo/sky',
        anchors: ['skyControls', 'skyTime', 'skyChart'],
        hintKey: 'topics.explorer.steps.sky',
      },
      {
        id: 'skyPanels',
        path: '/worlds/demo/sky',
        query: { panels: 'almanac' },
        anchors: ['skyPanels', 'skyChart'],
        hintKey: 'topics.explorer.steps.skyPanels',
      },
    ],
  },
}

export function isTopicTour(value: unknown): value is TopicTour {
  return typeof value === 'string' && (TOPIC_TOURS as readonly string[]).includes(value)
}

export function topicTourDef(tour: TopicTour): TopicTourDef {
  return TOPIC_TOUR_DEFS[tour]
}

export function topicStep(tour: TopicTour, stepId: string): TopicStepDef | undefined {
  return topicTourDef(tour).steps.find(step => step.id === stepId)
}

export function topicStepRoute(step: TopicStepDef): string {
  const query = new URLSearchParams(step.query ?? {}).toString()
  return query ? `${step.path}?${query}` : step.path
}

export function topicStepMatches(step: TopicStepDef, pathname: string, search: string): boolean {
  if (pathname !== step.path) return false
  const current = new URLSearchParams(search)
  const ignored = new Set(step.ignoreQuery ?? [])
  return Object.entries(step.query ?? {}).every(([key, value]) => ignored.has(key) || current.get(key) === value)
}

export function topicStepHintKey(step: TopicStepDef, flow: TutorialFlow): string {
  return flow === 'browser' && step.hintBrowserKey ? step.hintBrowserKey : step.hintKey
}
