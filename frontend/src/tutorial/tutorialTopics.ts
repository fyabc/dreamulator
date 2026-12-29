import { encodeRegionWindow } from '../viewers/map/regionWindow'
import type { TopicExample } from './topicExample'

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
  planet?: string
  steps: readonly TopicStepDef[]
}

export function topicTourDef(tour: TopicTour, example: TopicExample = {}): TopicTourDef {
  const { planet, place, branch, region } = example
  const body = planet ? '/' + encodeURIComponent(planet) : ''
  const demoMap = '/worlds/demo/globe' + body
  const location = place ? { lat: String(place.lat), lon: String(place.lon) } : undefined
  const selection = place ? { window: encodeRegionWindow(region?.view ?? { lat: place.lat, lon: place.lon, spanKm: 60 }) } : undefined
  const demoRegionQuery = { world: 'demo', ...(planet && { planet }), ...selection,
    ...(region && { water: region.digest }), ...(place && { radius: String(place.radius) }) }
  // The published city footprint can be smaller than the browser solver's
  // input range. Show its exact product first, then inspect a viable area.
  const trialQuery = region ? { ...demoRegionQuery, window: encodeRegionWindow({
    lat: region.view.lat, lon: region.view.lon, spanKm: 60,
  }) } : demoRegionQuery
  const explore = { ...location, ...(place && { radius: String(place.radius),
    ...(place.city ? { city: place.key } : { height: String(Math.round(place.radius / 5)) }) }) }
  const sky = { ...location, ...(planet && { from: planet }) }
  const definitions: Record<TopicTour, TopicTourDef> = {
    settlements: {
      id: 'settlements',
      world: 'demo',
      planet,
      steps: [
        {
          id: 'layer',
          path: demoMap,
          query: { layer: 'terrain', overlays: 'settlements' },
          ignoreQuery: ['layer'],
          anchors: ['layer-settlements', 'layerPanel', 'openLayers'],
          hintKey: 'topics.settlements.steps.layer',
        },
        {
          id: 'filters',
          path: demoMap,
          query: { layer: 'terrain', overlays: 'settlements' },
          ignoreQuery: ['layer'],
          anchors: ['settlementControls', 'layer-group-civilization', 'openLayers'],
          hintKey: 'topics.settlements.steps.filters',
        },
        {
          id: 'deepLink',
          path: demoMap,
          query: { layer: 'terrain', overlays: 'settlements', ...(place && { settlement: place.key }) },
          ignoreQuery: ['layer'],
          anchors: ['closeLayers', 'settlementInspector', 'cellDetails'],
          hintKey: 'topics.settlements.steps.deepLink',
        },
      ],
    },
    layers: {
      id: 'layers',
      world: 'demo',
      planet,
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
          anchors: ['closeLayers', 'inspector', 'cellDetails'],
          hintKey: 'topics.layers.steps.inspector',
        },
        {
          id: 'time',
          path: demoMap,
          query: { layer: 'temperature' },
          anchors: ['closeLayers', 'monthly', 'cellDetails'],
          hintKey: 'topics.layers.steps.time',
        },
      ],
    },
    branches: {
      id: 'branches',
      world: 'demo',
      planet,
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
          anchors: ['parameterFields', 'parameters', 'parametersMenu'],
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
          query: { ...(branch && { branch }), tab: 'parameters' },
          anchors: ['branchContext', 'parameters', 'parameterFields'],
          hintKey: 'topics.branches.steps.existingBranch',
          hintBrowserKey: 'topics.branches.steps.existingBranchBrowser',
        },
      ],
    },
    refinement: {
      id: 'refinement',
      world: 'demo',
      planet,
      steps: [
        {
          id: 'selection',
          path: demoMap,
          query: selection,
          anchors: ['regionOpen', 'region'],
          hintKey: 'topics.refinement.steps.selection',
        },
        {
          id: 'open',
          path: '/packs',
          query: demoRegionQuery,
          anchors: ['tierSwitch', 'regionTools'],
          hintKey: region ? 'topics.refinement.steps.published' : 'topics.refinement.steps.open',
        },
        {
          id: 'refine',
          path: '/packs',
          query: trialQuery,
          anchors: ['regionMethod', 'regionChecking', 'regionDevice', 'refine', 'browserRefine', 'regionAdvanced', 'regionTools'],
          hintKey: 'topics.refinement.steps.refine',
        },
        {
          id: 'repo',
          path: '/packs',
          query: trialQuery,
          anchors: ['repoPanel', 'repoLoading', 'repoFailed', 'repoOpen', 'regionMore'],
          hintKey: 'topics.refinement.steps.repo',
        },
      ],
    },
    explorer: {
      id: 'explorer',
      world: 'demo',
      planet,
      steps: [
        {
          id: 'explore',
          path: '/worlds/demo/explore' + body,
          query: explore,
          ignoreQuery: ['at'],
          anchors: ['exploreRegime', 'exploreTools'],
          hintKey: 'topics.explorer.steps.explore',
        },
        {
          id: 'exploreTools',
          path: '/worlds/demo/explore' + body,
          query: explore,
          ignoreQuery: ['at'],
          anchors: ['explorePlaceInfo', 'exploreTime', 'exploreRepo', 'exploreTools'],
          hintKey: 'topics.explorer.steps.exploreTools',
        },
        {
          id: 'sky',
          path: '/worlds/demo/sky',
          query: sky,
          anchors: ['skyControls', 'skyTime', 'skyChart'],
          hintKey: 'topics.explorer.steps.sky',
        },
        {
          id: 'skyPanels',
          path: '/worlds/demo/sky',
          query: { ...sky, panels: 'almanac' },
          anchors: ['skyPanels', 'skyChart'],
          hintKey: 'topics.explorer.steps.skyPanels',
        },
      ],
    },
  }
  return definitions[tour]
}

export function isTopicTour(value: unknown): value is TopicTour {
  return typeof value === 'string' && (TOPIC_TOURS as readonly string[]).includes(value)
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
  if (current.get('branch') && !step.query?.branch) return false
  const ignored = new Set(step.ignoreQuery ?? [])
  return Object.entries(step.query ?? {}).every(([key, value]) => ignored.has(key) ||
    (key === 'overlays' ? current.get(key)?.split(',').includes(value) : current.get(key) === value))
}

// A collapsed menu can point the way, but it is not the content of the lesson.
export function topicStepReady(step: string, anchor: string, pressed?: boolean) {
  if (anchor === 'closeLayers') return false
  switch (step) {
    case 'filters': return anchor === 'settlementControls'
    case 'deepLink': return anchor === 'settlementInspector'
    case 'time': return anchor === 'monthly' && pressed === true
    case 'refine': return anchor === 'regionMethod' || anchor === 'regionDevice'
    case 'repo': return anchor === 'repoPanel'
    default: return true
  }
}

export function topicStepHintKey(step: TopicStepDef, flow: TutorialFlow): string {
  return flow === 'browser' && step.hintBrowserKey ? step.hintBrowserKey : step.hintKey
}
