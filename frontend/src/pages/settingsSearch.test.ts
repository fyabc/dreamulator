import { describe, expect, it } from 'vitest'
import { filterSettings, SETTINGS_GROUPS } from './settingsSearch'

const dictionary: Record<string, string> = {
  'settings.groups.general.title': '常规与语言',
  'settings.groups.general.desc': '界面语言等基础选项。',
  'settings.groups.general.keywords': '常规 语言 language',
  'settings.general.title': '常规与语言',
  'settings.general.desc': '切换界面显示语言。',
  'settings.placeNames.keywords': '聚落 地名 原名 译名 音译 拼音',
  'settings.runtime.title': '当前所在端',
  'settings.runtime.desc': '显示当前打开的是静态站点还是连接本机 API 服务的 API 前端。',
  'settings.runtime.static': '静态站点（只读发布数据与浏览器本地世界）',
  'settings.runtime.api': 'API 前端（连接本机 FastAPI 服务）',
  'settings.groups.display.title': '地图与球面显示',
  'settings.groups.display.desc': '地图与球面渲染、叠加、指标栏和配色。',
  'settings.groups.display.keywords': '地图 球面 显示 display',
  'settings.mapDisplay.coastlines': '显示海岸线',
  'settings.mapDisplay.coastlinesHint': '在地形图层上叠加海岸线轮廓。',
  'settings.mapDisplay.hillshade': '地形起伏（山体阴影）',
  'settings.mapDisplay.hillshadeHint': '实时山体阴影。',
  'settings.mapDisplay.particles': '粒子流',
  'settings.mapDisplay.particlesHint': '风场粒子。',
  'settings.mapDisplay.inspector.title': '指标栏详情',
  'settings.mapDisplay.inspector.grid.label': '网格信息',
  'settings.mapDisplay.inspector.grid.hint': '显示单元格编号。',
  'settings.paletteTitle': '卫星群系配色',
  'settings.paletteHint': '调整群系颜色。',
  'settings.groups.navigation.title': '视图与导航',
  'settings.groups.navigation.desc': '滚轮切换和探索器光照。',
  'settings.groups.navigation.keywords': '导航 navigation',
  'settings.groups.compute.title': '计算与存储',
  'settings.groups.compute.desc': '计算设备与缓存。',
  'settings.groups.compute.keywords': '计算 存储 GPU CUDA 模型 缓存 cache',
  'settings.compute.title': '计算设备',
  'settings.compute.desc': '地形细化显卡。',
  'settings.models.title': '地形模型缓存',
  'settings.models.desc': '浏览器模型缓存。',
  'settings.gcmInitialization.label': 'EPS 大气环流模型（GCM）初始化策略',
  'settings.groups.developer.title': '开发与实验',
  'settings.groups.developer.desc': '开发者选项。',
  'settings.groups.developer.keywords': '开发 实验 developer',
  'settings.developer.title': '开发与实验功能',
  'devMode.toggle': '开发者模式',
  'experimental.toggle': '实验功能',
}
const translate = (key: string) => dictionary[key] ?? key
const allItems = new Set(SETTINGS_GROUPS.flatMap(group => group.items.map(item => item.id)))

describe('settings search', () => {
  it('returns all available groups and items when the query is empty', () => {
    const result = filterSettings('', translate, allItems)
    expect([...result.visibleGroups]).toEqual(SETTINGS_GROUPS.map(group => group.id))
    expect(result.visibleItems.has('language')).toBe(true)
    expect(result.visibleItems.has('coastlines')).toBe(true)
    expect(result.visibleItems.has('modelCache')).toBe(true)
  })

  it('filters to the matching setting within a group', () => {
    const result = filterSettings('海岸线', translate, allItems)
    expect([...result.visibleGroups]).toEqual(['display'])
    expect([...result.visibleItems]).toEqual(['coastlines'])
  })

  it('falls back to all group settings when a group keyword matches', () => {
    const result = filterSettings('CUDA', translate, allItems)
    expect([...result.visibleGroups]).toEqual(['compute'])
    expect(result.visibleItems.has('computeDevices')).toBe(true)
    expect(result.visibleItems.has('modelCache')).toBe(true)
  })

  it('hides conditional settings and groups when they are unavailable', () => {
    const available = new Set([...allItems].filter(id => id !== 'developerMode'))
    const eps = filterSettings('EPS', translate, available)
    expect([...eps.visibleGroups]).toEqual(['compute'])
    expect([...eps.visibleItems]).toEqual(['gcmInitialization'])
    const result = filterSettings('开发者模式', translate, available)
    expect(result.visibleGroups.size).toBe(0)
  })

  it('finds the place name preference under language by transliteration', () => {
    const result = filterSettings('音译', translate, allItems)
    expect([...result.visibleGroups]).toEqual(['general'])
    expect([...result.visibleItems]).toEqual(['placeNames'])
  })

  it('finds the runtime endpoint indicator by its text', () => {
    const result = filterSettings('静态站点', translate, allItems)
    expect([...result.visibleGroups]).toEqual(['general'])
    expect([...result.visibleItems]).toEqual(['runtime'])
  })

  it('matches model acronyms without matching the end of English words', () => {
    const en = (key: string) => key === 'settings.compute.help'
      ? 'An outdated driver keeps the browser from offering that GPU.'
      : translate(key)
    expect([...filterSettings('eps', en, allItems).visibleItems]).toEqual(['gcmInitialization'])
    expect(filterSettings('keeps', en, allItems).visibleItems.has('computeDevices')).toBe(true)
  })

  it('reports no matches with an empty result', () => {
    const result = filterSettings('no-such-setting', translate, allItems)
    expect(result.visibleGroups.size).toBe(0)
    expect(result.visibleItems.size).toBe(0)
  })
})
