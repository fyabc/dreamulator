import { describe, expect, it } from 'vitest'
import enTutorial from '../i18n/locales/en/tutorial.json'
import zhTutorial from '../i18n/locales/zh-CN/tutorial.json'
import { guideForRoute, markMilestone, observeTutorialRoute, startTopicTour, stepTopicTour, type TutorialProgress } from './tutorialProgress'
import { TOPIC_TOURS, topicStepRoute, topicTourDef, type TopicTour } from './tutorialTopics'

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
const regionSearch = `?world=${world}&planet=${planet}&branch=${branch}&window=24.1%2C121.45%2C150`

describe('workflow tutorial', () => {
  it('walks the local workflow through build, map, climate, refinement and backup', () => {
    const importStep: TutorialProgress = { flow: 'local', step: 'source' }
    const parameters = markMilestone(importStep, { type: 'imported', world })
    expect(parameters.step).toBe('parameters')
    expect(guideForRoute(parameters, overviewPath, '').anchors).toEqual(['parameters', 'parametersMenu'])
    expect(markMilestone(parameters, { type: 'parametersOpened', world }).step).toBe('build')
    expect(observeTutorialRoute(parameters, '/worlds/other', '?tab=parameters')).toBe(parameters)
    const build = observeTutorialRoute({ ...parameters, muted: true }, overviewPath, '?tab=parameters')
    expect(build).toMatchObject({ step: 'build', muted: false })
    expect(guideForRoute(build, overviewPath, '?tab=astronomy')).toMatchObject({
      active: false, to: overviewPath, anchors: ['building', 'build'],
    })
    expect(markMilestone(build, { type: 'built', world, branch })).toBe(build)
    const map = markMilestone(build, { type: 'built', world })
    expect(map.step).toBe('map')
    expect(guideForRoute(map, overviewPath, '')).toMatchObject({ anchors: ['browserMap', 'map'], chapter: 2 })
    expect(observeTutorialRoute(map, mapPath, '?creation=1')).toBe(map)
    const temperature = observeTutorialRoute(map, mapPath, '?layer=temperature')
    expect(temperature).toMatchObject({ planet, step: 'temperature' })
    expect(guideForRoute(temperature, mapPath, '').anchors).toEqual(['layer-temperature', 'layer-group-climate', 'openLayers'])
    const monthly = observeTutorialRoute(temperature, mapPath, '?layer=temperature')
    expect(monthly).toMatchObject({ planet, step: 'monthly' })
    expect(guideForRoute(monthly, mapPath, '').anchors).toEqual(['monthly', 'cellDetails'])
    const climate = observeTutorialRoute(monthly, mapPath, '?layer=temperature&monthly=1')
    expect(climate.step).toBe('climate')
    expect(guideForRoute(climate, mapPath, '').anchors).toEqual(['climate'])
    expect(guideForRoute(climate, '/help', '')).toMatchObject({
      active: false, to: `${mapPath}?layer=temperature&trial=climate`,
    })
    expect(markMilestone(climate, { type: 'labOpened', world }).step).toBe('region')
    const region = markMilestone(climate, { type: 'forked', world, planet, base: null, branch })
    expect(region).toMatchObject({ step: 'region', branch })
    expect(guideForRoute(region, mapPath, '').anchors).toEqual(['regionPreset', 'regionForm', 'regionOpen', 'region'])
    expect(observeTutorialRoute(region, '/packs', regionSearch.replace(branch, 'other'))).toBe(region)
    const refine = observeTutorialRoute(region, '/packs', regionSearch)
    expect(refine).toMatchObject({ step: 'refine', region: regionSearch })
    expect(guideForRoute(refine, '/packs', regionSearch).anchors).toEqual([
      'regionResult', 'browserSave', 'refineRun', 'browserRefineRun', 'browserRefine', 'refine', 'regionTools',
    ])
    expect(guideForRoute(refine, '/help', '')).toMatchObject({ active: false, to: `/packs${regionSearch}` })
    expect(markMilestone(refine, { type: 'regionResult', world, planet, branch: null })).toBe(refine)
    const backup = markMilestone(refine, { type: 'regionResult', world, planet, branch })
    expect(backup.step).toBe('backup')
    expect(guideForRoute(backup, overviewPath, '')).toMatchObject({ active: true, anchors: ['snapshot'], chapter: 4 })
    expect(markMilestone(backup, { type: 'backup', world }).step).toBe('done')
  })

  it('walks the browser workflow through build, map, refinement and backup', () => {
    const importStep: TutorialProgress = { flow: 'browser', step: 'source' }
    const build = markMilestone(importStep, { type: 'imported', world })
    expect(build.step).toBe('build')
    expect(guideForRoute(build, overviewPath, '')).toMatchObject({ active: true, anchors: ['browserBuild'], chapter: 1 })
    expect(markMilestone(build, { type: 'built', world, branch })).toBe(build)
    const built = markMilestone(build, { type: 'built', world })
    expect(built.step).toBe('map')
    const temperature = observeTutorialRoute(built, mapPath, '')
    expect(temperature).toMatchObject({ step: 'temperature', planet })
    const monthly = observeTutorialRoute(temperature, mapPath, '?layer=temperature')
    expect(monthly).toMatchObject({ step: 'monthly', planet })
    const climate = markMilestone(monthly, { type: 'monthly', world })
    expect(climate.step).toBe('climate')
    expect(markMilestone({ ...climate, step: 'monthly' }, { type: 'regionOpened', world }).step).toBe('region')
    const region = markMilestone(climate, { type: 'regionOpened', world })
    expect(region.step).toBe('region')
    // Browser region routes carry no branch; the progress branch is undefined.
    const browserRegion = `?world=${world}&planet=${planet}&window=24.1%2C121.45%2C150`
    const refine = observeTutorialRoute(region, '/packs', browserRegion)
    expect(refine).toMatchObject({ step: 'refine', region: browserRegion })
    expect(guideForRoute(refine, '/packs', browserRegion).anchors).toContain('browserSave')
    const backup = markMilestone(refine, { type: 'regionResult', world, planet, branch: null })
    expect(backup.step).toBe('backup')
    expect(guideForRoute(backup, overviewPath, dataSearch)).toMatchObject({
      active: true, anchors: ['browserBackup'], chapter: 4,
    })
    expect(guideForRoute(backup, overviewPath, '')).toMatchObject({ active: false, to: `${overviewPath}?tab=data` })
    expect(markMilestone(backup, { type: 'backup', world: 'other' })).toBe(backup)
    expect(markMilestone(backup, { type: 'backup', world }).step).toBe('done')
  })
})


describe('topic tutorials', () => {
  it('defines short topic tours with stable routes and anchors', () => {
    for (const tour of TOPIC_TOURS) {
      const definition = topicTourDef(tour)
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
        world: definition.world, planet: definition.planet })
      const guide = guideForRoute(progress, '/help', '')
      expect(guide).toMatchObject({ active: false, to: topicStepRoute(definition.steps[0]),
        titleKey: `topics.${tour}.title`, stepIndex: 0, stepCount: definition.steps.length })
      expect(guide.chapter).toBeUndefined()
    }
  })

  it('walks a topic tour with next/previous and completes it', () => {
    let progress = startTopicTour('settlements', 'local')
    const definition = topicTourDef('settlements')
    expect(guideForRoute(progress, definition.steps[0].path, '?layer=settlements')).toMatchObject({
      active: true, anchors: ['layer-settlements', 'layerPanel', 'openLayers'], hintKey: 'topics.settlements.steps.layer',
    })
    const first = progress
    progress = stepTopicTour(progress, 1)
    expect(progress.step).toBe(definition.steps[1].id)
    expect(stepTopicTour(progress, -1)).toMatchObject({ step: first.step })
    const deepLink = stepTopicTour(progress, 1)
    expect(deepLink.step).toBe('deepLink')
    expect(guideForRoute(deepLink, definition.steps[2].path,
      '?layer=settlements&settlement=124018')).toMatchObject({ active: true, hintKey: 'topics.settlements.steps.deepLink' })
    const done = stepTopicTour(deepLink, 1)
    expect(done.step).toBe('done')
    expect(stepTopicTour(done, 1)).toBe(done)
    expect(guideForRoute(done, definition.steps[2].path, '')).toMatchObject({
      active: true, anchors: [], hintKey: 'topics.complete', stepId: 'done',
    })
    expect(markMilestone(deepLink, { type: 'built', world: 'demo' })).toBe(deepLink)
    expect(observeTutorialRoute(deepLink, '/worlds/demo/map/satellite_demo', '?layer=settlements')).toBe(deepLink)
  })

  it('keeps layer steps on the chosen globe and points to collapsed mobile controls', () => {
    const globe = '/worlds/demo/globe/satellite_demo'
    const panel = startTopicTour('layers', 'browser')
    expect(guideForRoute(panel, globe, '?layer=terrain')).toMatchObject({
      active: true, anchors: ['openLayers', 'layerPanel'],
    })
    const flat = '/worlds/demo/map/satellite_demo'
    expect(guideForRoute(panel, flat, '?layer=terrain').active).toBe(true)
    const change = stepTopicTour(panel, 1)
    expect(guideForRoute(change, globe, '?layer=terrain').to).toBe(`${globe}?layer=koppen`)
    const inspect = stepTopicTour(change, 1)
    const time = stepTopicTour(inspect, 1)
    expect(guideForRoute(inspect, globe, '?layer=temperature').anchors).toContain('cellDetails')
    expect(guideForRoute(time, globe, '?layer=temperature').anchors).toEqual(['monthly', 'cellDetails'])
    expect(guideForRoute(time, '/worlds/earth/globe/planet_terra', '?layer=temperature').active).toBe(false)
  })

  it('matches routes with extra query parameters and rejects other targets', () => {
    const progress = { ...startTopicTour('refinement', 'local'), step: 'open' }
    const step = topicTourDef('refinement').steps.find(item => item.id === 'open')!
    expect(guideForRoute(progress, '/packs', '?world=demo&planet=satellite_demo&window=0,0,60&radius=6817&tier=90m'))
      .toMatchObject({ active: true, hintKey: 'topics.refinement.steps.open' })
    expect(guideForRoute(progress, '/packs', '?world=demo&planet=other&window=0,0,60').active).toBe(false)
    expect(guideForRoute(progress, '/worlds/demo/map/satellite_demo', '?window=0,0,60').active).toBe(false)
    expect(topicStepRoute(step)).toContain('window=0%2C0%2C60')
  })

  it('uses browser-specific guidance for branch tutorials', () => {
    const local = { ...startTopicTour('branches', 'local'), step: 'saveAsBranch' }
    const browser = { ...startTopicTour('branches', 'browser'), step: 'saveAsBranch' }
    expect(guideForRoute(local, '/help', '').hintKey).toBe('topics.branches.steps.saveAsBranch')
    expect(guideForRoute(browser, '/help', '').hintKey).toBe('topics.branches.steps.saveAsBranchBrowser')
    const existing = { ...startTopicTour('branches', 'browser'), step: 'existingBranch' }
    expect(guideForRoute(existing, '/help', '').hintKey).toBe('topics.branches.steps.existingBranchBrowser')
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
        for (const step of topicTourDef(tour).steps) {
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
