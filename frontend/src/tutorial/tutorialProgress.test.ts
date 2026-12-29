import { describe, expect, it } from 'vitest'
import enTutorial from '../i18n/locales/en/tutorial.json'
import zhTutorial from '../i18n/locales/zh-CN/tutorial.json'
import { tutorialMilestone, useWorkflowTutorial, advanceWorkflow, confirmDownload, migrateWorkflow, guideForRoute, markMilestone, observeTutorialRoute, startTopicTour, stepTopicTour, type TutorialProgress } from './tutorialProgress'
import { choosePlace } from './topicExample'
import { TOPIC_TOURS, topicStepReady, topicStepRoute, topicTourDef, type TopicTour } from './tutorialTopics'

function lookup(document: unknown, path: string) {
  let node: unknown = document
  for (const part of path.split('.')) {
    if (!node || typeof node !== 'object') return undefined
    node = (node as Record<string, unknown>)[part]
  }
  return node
}

const world = 'guide-earth'
const planet = 'planet_terra'
const branch = 'tilt'
const overviewPath = `/worlds/${world}`
const dataSearch = '?tab=data'
const mapPath = `${overviewPath}/globe/${planet}`
describe.each(['local', 'browser'] as const)('%s creator tutorial', flow => {
  const source: TutorialProgress = { flow, step: 'source' }
  const build = markMilestone(source, { type: 'imported', world })
  const built = { type: 'built', world, id: 'build1' } as const
  const map = markMilestone(build, built)
  const explore = observeTutorialRoute(map, mapPath, '')
  const zip = { type: 'zipRequested', ids: ['terrain', 'roads', 'coast'], width: 1024, world, planet, branch: null, buildId: built.id } as const
  const backup = { type: 'backupRequested', world, buildId: built.id } as const

  it('prefers the current map preview over naming and provides guidance in both languages', () => {
    const guide = guideForRoute(source, '/new-world', '?start=heightmap')
    expect(guide.anchors).toEqual(['samplePreview', 'outlinePreview', 'preview', 'configure', 'upload'])
    for (const name of guide.anchors.slice(0, 3)) {
      for (const messages of [zhTutorial, enTutorial]) {
        expect(lookup(messages, 'hint.' + name)).toBeTruthy()
      }
    }
  })

  it('requires a successful build, then allows both projections and a layered ZIP', () => {
    expect(guideForRoute(source, '/new-world', '?start=heightmap')).toMatchObject({ active: true, chapter: 1 })
    expect(guideForRoute(build, overviewPath, '')).toMatchObject({ active: true, chapter: 2 })
    expect(observeTutorialRoute(build, mapPath, '')).toBe(build)
    expect(markMilestone(build, { ...built, branch })).toBe(build)
    expect(observeTutorialRoute(map, mapPath, '?creation=1')).toBe(map)
    expect(observeTutorialRoute(map, mapPath, '?branch=other')).toBe(map)
    expect(explore).toMatchObject({ step: 'explore', planet })
    expect(guideForRoute(explore, mapPath.replace('globe', 'map'), '')).toMatchObject({ active: true, chapter: 3 })
    const layers = advanceWorkflow(explore)
    expect(guideForRoute(layers, mapPath, '')).toMatchObject({ active: true, chapter: 4 })
    expect(guideForRoute(layers, '/help', '')).toMatchObject({ active: false, to: mapPath })
    const pending = markMilestone(layers, zip)
    expect(pending).toMatchObject({ step: 'export', pendingZip: { ids: zip.ids, width: 1024 } })
    expect(markMilestone(layers, { ...zip, ids: ['terrain'] })).toBe(layers)
    expect(markMilestone(pending, { ...zip, width: 2048 }).pendingZip?.width).toBe(2048)
    expect(markMilestone(pending, { ...built, id: 'build2' }).pendingZip).toBeUndefined()
    expect(confirmDownload(layers, 'layers')).toBe(layers)
    expect(confirmDownload(pending, 'backup')).toBe(pending)
    expect(markMilestone(pending, zip)).toEqual(pending)
    const save = confirmDownload(pending, 'layers')
    expect(save.pendingZip).toBeUndefined()
    expect(guideForRoute(save, overviewPath, dataSearch)).toMatchObject({ active: true, chapter: 5 })
    expect(confirmDownload(save, 'backup')).toBe(save)
    const waiting = markMilestone(save, backup)
    expect(markMilestone(waiting, backup)).toEqual(waiting)
    expect(waiting.step).toBe('backup')
    expect(advanceWorkflow(waiting)).toBe(waiting)
    expect(confirmDownload(waiting, 'backup').step).toBe('done')
  })

  it('records early backups, checks scope, and resets only on a new build', () => {
    const first = markMilestone(explore, backup)
    expect(markMilestone(first, built)).toBe(first)
    expect(markMilestone(first, { ...zip, planet: 'another' })).toBe(first)
    expect(markMilestone(first, { ...zip, branch })).toBe(first)
    expect(markMilestone(first, { ...zip, world: 'other' })).toBe(first)
    const pending = markMilestone(first, zip)
    expect(confirmDownload(pending, 'backup')).toBe(pending)
    const second = confirmDownload(pending, 'layers')
    expect(confirmDownload(second, 'layers')).toBe(second)
    expect(confirmDownload(second, 'backup').step).toBe('done')
    const fresh = markMilestone(first, { ...built, id: 'build2' })
    expect(fresh.backup).toBeUndefined()
    expect(markMilestone(fresh, zip)).toBe(fresh)
  })

  it('distinguishes skipping, download requests, and user confirmation', () => {
    const requested = markMilestone(explore, backup)
    const skipped = advanceWorkflow(advanceWorkflow(requested))
    expect(skipped).toMatchObject({ step: 'backup', layers: 'skipped', backup: 'requested' })
    expect(confirmDownload(skipped, 'backup').step).toBe('done')
    expect(advanceWorkflow(markMilestone(explore, zip))).toMatchObject({ step: 'backup', layers: 'skipped' })
    expect(markMilestone(skipped, { ...backup, buildId: 'stale' })).toBe(skipped)
    expect(migrateWorkflow({ ...skipped, backup: 'ready' })).toEqual(skipped)
  })

  it('keeps the creator project and pending requests while visiting another topic', () => {
    const { update } = useWorkflowTutorial.getState()
    update(() => explore)
    update(() => startTopicTour('layers', flow))
    tutorialMilestone(backup)
    expect(useWorkflowTutorial.getState().progress?.tour).toBe('layers')
    update(() => null)
    expect(useWorkflowTutorial.getState().progress).toMatchObject({ step: 'explore', world, muted: true, backup: 'requested' })
    expect(useWorkflowTutorial.getState().suspended).toBeNull()
    update(() => null)
  })

  it('continues old lessons without inferring downloads', () => {
    expect(migrateWorkflow({ flow, world, step: 'refine' })).toEqual({ flow, world, step: 'map' })
    expect(migrateWorkflow({ flow, world, step: 'parameters' })?.step).toBe('build')
    expect(migrateWorkflow(markMilestone(explore, zip))?.step).toBe('export')
  })
})

describe('topic tutorials', () => {
  const example = { planet: 'satellite_demo', branch: 'other',
    place: { key: '034512', lat: 13, lon: -7, city: false, radius: 7321.5 } }
  const guideAt = (progress: TutorialProgress, path: string, search: string) =>
    guideForRoute(progress, path, search, example)

  it('uses the published footprint while keeping settlement and sky links independent', () => {
    const place = { ...example.place, name: 'Senan', city: true }
    const region = { digest: 'd'.repeat(64), view: { lat: 13.1, lon: -7.2, spanKm: 6 } }
    const site = { ...example, place, region }
    const [selection, ...regional] = topicTourDef('refinement', site).steps
    expect(selection.query).toEqual({ window: '13.1,-7.2,6' })
    expect(regional[0].query).toMatchObject({ ...selection.query, water: region.digest })
    for (const step of regional.slice(1)) expect(step.query).toMatchObject({ window: '13.1,-7.2,60' })
    expect(topicTourDef('settlements', site).steps[2].query?.settlement).toBe(place.key)
    expect(topicTourDef('explorer', site).steps[0].query?.at).toBeUndefined()
  })

  it('joins valid city plans to the inventory and otherwise prefers a populated coast', () => {
    const site = { id: 'civ/settlement/000006', lat: 5, lon: 11, population: 5000 }
    const coast = { ...site, id: '000007', population: 1300, water_source: { kind: 'ocean' } }
    const sites = [site, { ...coast, id: '000008', population: 900 }, coast, { ...site, lat: NaN }]
    const plan = { settlement_key: '000006', anchor: { lat: 5.1, lon: 11.2 } }
    expect(choosePlace('demo', 'moon', 4000, sites, [
      { ...plan, planet: 'another' }, { ...plan, world: 'earth' }, { ...plan, checks: { passed: false } },
      { ...plan, settlement_key: '123456' },
    ])).toEqual({ key: '000007', city: false, lat: 5, lon: 11, radius: 4000 })
    expect(choosePlace('demo', 'moon', 4000, sites, [plan])).toMatchObject({
      key: '000006', city: true, lat: 5.1, lon: 11.2,
    })
    expect(choosePlace('demo', 'moon', 4000, [site], [])?.key).toBe('000006')
    expect(choosePlace('demo', 'moon', 4000, [{ ...site, name: ' Senan ' }], [plan])?.name).toBe('Senan')
    expect(choosePlace('demo', 'moon', 4000, [], [plan])).toBeUndefined()
    expect(choosePlace('demo', 'moon', NaN, sites, [])).toBeUndefined()
  })

  it('shares a location across the explorer and sky and allows changing the clock', () => {
    const [flight, , sky] = topicTourDef('explorer', example).steps
    expect(flight.query).toMatchObject({ lat: '13', lon: '-7', radius: '7321.5' })
    expect(flight.query).not.toHaveProperty('city')
    expect(sky.query).toMatchObject({ lat: '13', lon: '-7', from: example.planet })
    const modified = new URLSearchParams({ ...flight.query, at: '3.4' })
    expect(guideAt(startTopicTour('explorer'), flight.path, modified.toString()).active).toBe(true)
    const city = topicTourDef('explorer', { ...example, place: { ...example.place, city: true } })
    expect(city.steps[0].query?.city).toBe('034512')
    expect(topicTourDef('branches', example).steps[3].query?.branch).toBe('other')
  })

  it('waits for the target behind collapsed controls and accepts the device explanation', () => {
    expect(topicStepReady('filters', 'openLayers')).toBe(false)
    expect(topicStepReady('filters', 'settlementControls')).toBe(true)
    expect(topicStepReady('inspector', 'closeLayers')).toBe(false)
    expect(topicStepReady('deepLink', 'cellDetails')).toBe(false)
    expect(topicStepReady('refine', 'regionAdvanced')).toBe(false)
    expect(topicStepReady('refine', 'regionDevice')).toBe(true)
    expect(topicStepReady('refine', 'regionMethod')).toBe(true)
    expect(topicStepReady('repo', 'repoOpen')).toBe(false)
    expect(topicStepReady('repo', 'repoPanel')).toBe(true)
    expect(topicStepReady('time', 'monthly', false)).toBe(false)
    expect(topicStepReady('time', 'monthly', true)).toBe(true)
  })

  it('defines short topic tours with stable routes and anchors', () => {
    for (const tour of TOPIC_TOURS) {
      const definition = topicTourDef(tour, example)
      expect(definition.world).toBeTruthy()
      expect(definition.planet).toBeTruthy()
      expect(definition.steps.length).toBeGreaterThanOrEqual(3)
      expect(new Set(definition.steps.map(step => step.id)).size).toBe(definition.steps.length)
      for (const step of definition.steps) {
        expect(step.anchors.length).toBeGreaterThan(0)
        expect(step.hintKey).toBeTruthy()
        expect(topicStepRoute(step).startsWith(step.path)).toBe(true)
      }
      const progress = startTopicTour(tour, 'local')
      expect(progress).toMatchObject({ flow: 'local', tour, step: definition.steps[0].id,
        world: definition.world })
      const guide = guideAt(progress, '/help', '')
      expect(guide).toMatchObject({ active: false, to: topicStepRoute(definition.steps[0]),
        titleKey: `topics.${tour}.title`, stepIndex: 0, stepCount: definition.steps.length })
      expect(guide.chapter).toBeUndefined()
    }
  })

  it('walks a topic tour with next/previous and completes it', () => {
    let progress = startTopicTour('settlements', 'local')
    const definition = topicTourDef('settlements', example)
    expect(guideAt(progress, definition.steps[0].path, '?layer=terrain&overlays=settlements')).toMatchObject({
      active: true, anchors: ['layer-settlements', 'layerPanel', 'openLayers'], hintKey: 'topics.settlements.steps.layer',
    })
    const first = progress
    progress = stepTopicTour(progress, 1)
    expect(progress.step).toBe(definition.steps[1].id)
    expect(stepTopicTour(progress, -1)).toMatchObject({ step: first.step })
    const deepLink = stepTopicTour(progress, 1)
    expect(deepLink.step).toBe('deepLink')
    expect(guideAt(deepLink, definition.steps[2].path,
      '?layer=terrain&overlays=settlements&settlement=034512')).toMatchObject({ active: true, hintKey: 'topics.settlements.steps.deepLink' })
    const path = definition.steps[2].path
    expect(guideAt(deepLink, path, '?overlays=settlements').active).toBe(false)
    expect(guideAt(deepLink, path, '?overlays=settlements,roads&settlement=034512').active).toBe(true)
    expect(guideAt(deepLink, path, '?overlays=settlements&settlement=034512&branch=other').active).toBe(false)
    const done = stepTopicTour(deepLink, 1)
    expect(done.step).toBe('done')
    expect(stepTopicTour(done, 1)).toBe(done)
    expect(guideAt(done, definition.steps[2].path, '')).toMatchObject({
      active: true, anchors: [], hintKey: 'topics.complete', stepId: 'done',
    })
    expect(markMilestone(deepLink, { type: 'built', world: 'demo', id: 'build2' })).toBe(deepLink)
    expect(observeTutorialRoute(deepLink, '/worlds/demo/map/satellite_demo', '?layer=terrain&overlays=settlements')).toBe(deepLink)
  })

  it('keeps layer steps on the chosen globe and points to collapsed mobile controls', () => {
    const globe = '/worlds/demo/globe/satellite_demo'
    const panel = startTopicTour('layers', 'browser')
    expect(guideAt(panel, globe, '?layer=terrain')).toMatchObject({
      active: true, anchors: ['openLayers', 'layerPanel'],
    })
    const flat = '/worlds/demo/map/satellite_demo'
    expect(guideAt(panel, flat, '?layer=terrain').active).toBe(true)
    const change = stepTopicTour(panel, 1)
    expect(guideAt(change, globe, '?layer=terrain').to).toBe(`${globe}?layer=koppen`)
    const inspect = stepTopicTour(change, 1)
    const time = stepTopicTour(inspect, 1)
    expect(guideAt(inspect, globe, '?layer=temperature').anchors).toContain('cellDetails')
    expect(guideAt(time, globe, '?layer=temperature').anchors).toEqual(['closeLayers', 'monthly', 'cellDetails'])
    expect(guideAt(time, '/worlds/earth/globe/planet_terra', '?layer=temperature').active).toBe(false)
  })

  it('matches routes with extra query parameters and rejects other targets', () => {
    const progress = { ...startTopicTour('refinement', 'local'), step: 'open' }
    const step = topicTourDef('refinement', example).steps.find(item => item.id === 'open')!
    expect(guideAt(progress, '/packs', '?world=demo&planet=satellite_demo&window=13,-7,60&radius=7321.5&tier=90m'))
      .toMatchObject({ active: true, hintKey: 'topics.refinement.steps.open' })
    expect(guideAt(progress, '/packs', '?world=demo&planet=other&window=13,-7,60').active).toBe(false)
    expect(guideAt(progress, '/worlds/demo/map/satellite_demo', '?window=13,-7,60').active).toBe(false)
    expect(topicStepRoute(step)).toContain('window=13%2C-7%2C60')
    const query = new URLSearchParams(step.query).toString()
    const selection = startTopicTour('refinement', 'local')
    expect(observeTutorialRoute(selection, '/packs', query, example, '/worlds/demo/globe/satellite_demo').step).toBe('open')
    expect(observeTutorialRoute(selection, '/packs', query, example, '/packs')).toBe(selection)
    expect(observeTutorialRoute(selection, '/packs', query + '&branch=other', example, '/help')).toBe(selection)
  })

  it('uses browser-specific guidance for branch tutorials', () => {
    const local = { ...startTopicTour('branches', 'local'), step: 'saveAsBranch' }
    const browser = { ...startTopicTour('branches', 'browser'), step: 'saveAsBranch' }
    expect(guideAt(local, '/help', '').hintKey).toBe('topics.branches.steps.saveAsBranch')
    expect(guideAt(browser, '/help', '').hintKey).toBe('topics.branches.steps.saveAsBranchBrowser')
    const existing = { ...startTopicTour('branches', 'browser'), step: 'existingBranch' }
    expect(guideAt(existing, '/help', '').hintKey).toBe('topics.branches.steps.existingBranchBrowser')
  })

  it('has zh-CN and en strings for every topic and step', () => {
    for (const locale of [zhTutorial, enTutorial]) {
      for (const key of ['previous', 'next', 'finish', 'stepCount', 'topics.start', 'topics.complete']) {
        const value = lookup(locale, key)
        expect(typeof value, key).toBe('string')
        expect((value as string).trim().length, key).toBeGreaterThan(0)
      }
      for (const tour of TOPIC_TOURS as readonly TopicTour[]) {
        for (const key of [`topics.${tour}.title`, `topics.${tour}.summary`]) {
          const value = lookup(locale, key)
          expect(typeof value, key).toBe('string')
          expect((value as string).trim().length, key).toBeGreaterThan(0)
        }
        for (const step of topicTourDef(tour, example).steps) {
          for (const key of [step.hintKey, step.hintBrowserKey].filter((value): value is string => Boolean(value))) {
            const value = lookup(locale, key)
            expect(typeof value, key).toBe('string')
            expect((value as string).trim().length, key).toBeGreaterThan(0)
            expect(value as string, key).not.toContain('parameterLab')
          }
        }
      }
    }
  })
})
