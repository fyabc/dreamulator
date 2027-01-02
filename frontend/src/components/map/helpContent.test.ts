import { createInstance } from 'i18next'
import { describe, expect, it } from 'vitest'
import en from '../../i18n/locales/en/help.json'
import zh from '../../i18n/locales/zh-CN/help.json'
import { helpChapters } from './helpContent'

describe('help navigation', () => {
  it.each([['zh-CN', zh], ['en', en]] as const)('includes every authored %s entry in reading order', async (lng, help) => {
    const i18n = createInstance()
    await i18n.init({ lng, fallbackLng: false, resources: { [lng]: { help } } })
    const chapters = helpChapters(key => i18n.t(key))
    const worlds = chapters.find(c => c.id === 'worlds')
    expect(worlds?.entries.map(entry => entry.id)).toEqual([
      'worlds-create', 'worlds-open', 'worlds-build-options', 'worlds-planet-parameters',
      'worlds-overview', 'worlds-navigation', 'worlds-structure', 'worlds-branches', 'worlds-build',
    ])
    const stellar = chapters.find(c => c.id === 'stellar-viewer')
    expect(stellar?.entries.map(entry => entry.id)).toEqual(
      ['parameters', 'structure', 'properties', 'orbits', 'controls', 'textures', 'habitable-zone', 'details']
        .map(slug => 'stellar-viewer-' + slug),
    )
    const packs = chapters.find(c => c.id === 'packs')
    expect(packs?.entries.find(e => e.id === 'packs-refinement')?.title).toBe(help.section.packs.entries[1].title)
    expect(packs?.entries.find(e => e.id === 'packs-export')?.title).toBe(help.section.packs.entries[2].title)
    expect(packs?.entries.find(e => e.id === 'packs-browser')?.title).toBe(help.section.packs.entries[8].title)
    for (const section of Object.values(help.section)) {
      if (!('entries' in section)) continue
      const chapter = chapters.find(c => c.title === section.title)
      expect(chapter?.entries.map(({ title, content }) => ({ title, content }))).toEqual(section.entries)
    }
    for (const chapter of chapters) {
      expect(chapter.entries.length).toBeGreaterThan(0)
      expect(chapter.title).not.toMatch(/^(section|layerGroup)\./)
      for (const entry of chapter.entries) {
        expect(entry.title).not.toMatch(/^(layer|control|concept)\./)
        expect(entry.content).not.toMatch(/^(layer|control|concept)\./)
      }
    }
  })

  it('preserves chapter targets and gives each subheading a unique language-independent link', () => {
    const ids = (language: string) => helpChapters(key => language + key)
      .flatMap(chapter => [chapter.id, ...chapter.entries.map(e => e.id)])
    const targets = ids('en')
    expect(ids('zh')).toEqual(targets)
    expect(new Set(targets).size).toBe(targets.length)
    expect(targets.every(id => /^[a-zA-Z0-9-]+$/.test(id))).toBe(true)
    expect(targets).toEqual(expect.arrayContaining([
      'map-climate', 'map-time', 'map-controls', 'stellar-viewer', 'packs', 'region-selection',
      'worlds-branches', 'packs-browser', 'map-climate-precipitation', 'sky-viewer-events',
    ]))
  })
})
