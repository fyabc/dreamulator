/**
 * Search metadata for the settings page.
 *
 * Settings are grouped into five durable categories — general & language,
 * map & sphere display, views & navigation, compute & storage, and
 * development & experiments. Every editable setting belongs to one group
 * (`SETTINGS_GROUPS`) and contributes its label/help i18n keys to search;
 * group keywords cover cross-cutting terms such as GPU, cache, or language.
 *
 * Adding a setting: place it inside its group's section in SettingsPage,
 * give it a `data-settings-item` id, and register that id here with the i18n
 * keys (or extra keywords) that should find it. Keep existing storage keys
 * and defaults unchanged; this metadata is presentation/search only.
 */

export type SettingsGroupId = 'general' | 'display' | 'navigation' | 'compute' | 'developer'

export interface SettingsItemDef {
  id: string
  keys: string[]
  /** Optional literal search text (biome names, technical terms). */
  keywords?: string
}

export interface SettingsGroupDef {
  id: SettingsGroupId
  titleKey: string
  descKey: string
  keywordsKey: string
  defaultOpen: boolean
  items: SettingsItemDef[]
}

const ZOOM_KEYS = [
  'settings.zoom.title',
  'settings.zoom.desc',
  'settings.zoom.stellarZoomTarget',
  'settings.zoom.stellarZoomTargetHint',
  'settings.zoom.globeToStellar',
  'settings.zoom.globeToRegion',
  'settings.zoom.mapToStellar',
  'settings.zoom.mapToRegion',
  'settings.zoom.regionToGlobal',
  'settings.zoom.regionToExplore',
  'settings.zoom.exploreToStellar',
]

const LIGHTING_KEYS = [
  'settings.exploreLighting.title',
  'settings.exploreLighting.desc',
  'settings.exploreLighting.ambient',
  'settings.exploreLighting.ambientHint',
  'settings.exploreLighting.exposure',
  'settings.exploreLighting.exposureHint',
]

const INSPECTOR_ITEMS: SettingsItemDef[] = (
  ['grid', 'geology', 'climate', 'currents', 'ecology', 'civilization'] as const
).map((detail) => ({
  id: `inspector-${detail}`,
  keys: [
    'settings.mapDisplay.inspector.title',
    `settings.mapDisplay.inspector.${detail}.label`,
    `settings.mapDisplay.inspector.${detail}.hint`,
  ],
}))

export const SETTINGS_GROUPS: SettingsGroupDef[] = [
  {
    id: 'general',
    titleKey: 'settings.groups.general.title',
    descKey: 'settings.groups.general.desc',
    keywordsKey: 'settings.groups.general.keywords',
    defaultOpen: true,
    items: [
      { id: 'language', keys: ['settings.general.title', 'settings.general.desc'] },
      { id: 'placeNames', keys: ['settings.placeNames.title', 'settings.placeNames.locale',
        'settings.placeNames.original', 'settings.placeNames.keywords'] },
      { id: 'runtime', keys: ['settings.runtime.title', 'settings.runtime.desc', 'settings.runtime.static', 'settings.runtime.api'] },
    ],
  },
  {
    id: 'display',
    titleKey: 'settings.groups.display.title',
    descKey: 'settings.groups.display.desc',
    keywordsKey: 'settings.groups.display.keywords',
    defaultOpen: false,
    items: [
      { id: 'coastlines', keys: ['settings.mapDisplay.coastlines', 'settings.mapDisplay.coastlinesHint'] },
      { id: 'hillshade', keys: ['settings.mapDisplay.hillshade', 'settings.mapDisplay.hillshadeHint'] },
      { id: 'particles', keys: ['settings.mapDisplay.particles', 'settings.mapDisplay.particlesHint'] },
      ...INSPECTOR_ITEMS,
      { id: 'palette', keys: ['settings.paletteTitle', 'settings.paletteHint'] },
    ],
  },
  {
    id: 'navigation',
    titleKey: 'settings.groups.navigation.title',
    descKey: 'settings.groups.navigation.desc',
    keywordsKey: 'settings.groups.navigation.keywords',
    defaultOpen: false,
    items: [
      { id: 'zoom', keys: ZOOM_KEYS },
      { id: 'exploreLighting', keys: LIGHTING_KEYS },
    ],
  },
  {
    id: 'compute',
    titleKey: 'settings.groups.compute.title',
    descKey: 'settings.groups.compute.desc',
    keywordsKey: 'settings.groups.compute.keywords',
    defaultOpen: false,
    items: [
      {
        id: 'computeDevices',
        keys: ['settings.compute.title', 'settings.compute.desc', 'settings.compute.help', 'settings.compute.lookup'],
      },
      {
        id: 'gcmInitialization',
        keys: ['settings.gcmInitialization.label', 'settings.gcmInitialization.help'],
      },
      {
        id: 'modelCache',
        keys: ['settings.models.title', 'settings.models.desc', 'settings.models.tier.90m', 'settings.models.tier.30m'],
      },
    ],
  },
  {
    id: 'developer',
    titleKey: 'settings.groups.developer.title',
    descKey: 'settings.groups.developer.desc',
    keywordsKey: 'settings.groups.developer.keywords',
    defaultOpen: false,
    items: [
      {
        id: 'developerMode',
        keys: ['settings.developer.title', 'settings.developer.desc', 'devMode.toggle', 'devMode.forced', 'experimental.toggle'],
      },
    ],
  },
]

export interface SettingsSearchResult {
  /** Groups that have at least one matching (or available) setting. */
  visibleGroups: Set<SettingsGroupId>
  /** Items to show; equals all available items when the query is empty. */
  visibleItems: Set<string>
  /** Groups whose group title/description/keywords matched (all items shown). */
  groupMatched: Set<SettingsGroupId>
}

/**
 * Match setting labels, help text and group keywords. An item is reported
 * only when it is in `availableItems` (conditional settings such as the GCM
 * strategy or developer mode do not appear when their environment hides them).
 */
export function filterSettings(
  query: string,
  translate: (key: string) => string,
  availableItems: ReadonlySet<string>,
  extras: Record<string, string> = {},
): SettingsSearchResult {
  const needle = query.trim().toLocaleLowerCase()
  // Match model acronyms as words so e.g. "keeps" cannot bury EPS in unrelated results.
  const acronym = needle === 'eps' || needle === 'gcm' ? new RegExp('\\b' + needle + '\\b') : null
  const matches = (text: string) => acronym ? acronym.test(text) : text.includes(needle)
  const visibleGroups = new Set<SettingsGroupId>()
  const visibleItems = new Set<string>()
  const groupMatched = new Set<SettingsGroupId>()
  for (const group of SETTINGS_GROUPS) {
    const available = group.items.filter((item) => availableItems.has(item.id))
    if (!available.length) continue
    const groupText = [translate(group.titleKey), translate(group.descKey), translate(group.keywordsKey)]
      .join(' ')
      .toLocaleLowerCase()
    const groupMatches = matches(groupText)
    if (!needle) {
      groupMatched.add(group.id)
      visibleGroups.add(group.id)
      for (const item of available) visibleItems.add(item.id)
      continue
    }
    let itemMatched = false
    for (const item of available) {
      const text = [...item.keys.map(translate), item.keywords ?? '', extras[item.id] ?? '']
        .join(' ')
        .toLocaleLowerCase()
      if (matches(text)) {
        visibleItems.add(item.id)
        itemMatched = true
      }
    }
    // Item labels/help are more precise than group keywords; only fall back
    // to showing the whole group when the match came from its title/desc/keywords.
    if (itemMatched) {
      visibleGroups.add(group.id)
    } else if (groupMatches) {
      groupMatched.add(group.id)
      visibleGroups.add(group.id)
      for (const item of available) visibleItems.add(item.id)
    }
  }
  return { visibleGroups, visibleItems, groupMatched }
}
