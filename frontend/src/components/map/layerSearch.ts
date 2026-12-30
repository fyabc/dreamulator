interface NamedItem {
  id: string
  label: string
  aliases?: readonly string[]
}

export interface LayerGroup<L extends NamedItem> extends NamedItem {
  radioMembers: L[]
  toggleMembers: L[]
}

function normalize(value: string): string {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

/** Search only the rows already exposed by this world, data source and mode. */
export function filterLayerGroups<L extends NamedItem>(
  groups: LayerGroup<L>[], query: string, labels: (key: string) => string[],
): LayerGroup<L>[] {
  const terms = normalize(query).trim().split(/\s+/)
  if (!terms[0]) return groups

  return groups.map(group => {
    const category = labels(group.label).map(normalize)
    const matches = (layer: L) => {
      const fields = [...category, normalize(layer.id), ...[layer.label, ...layer.aliases ?? []].flatMap(labels).map(normalize)]
      return terms.every(term => fields.some(field => field.includes(term)))
    }
    return {
      ...group,
      radioMembers: group.radioMembers.filter(matches),
      toggleMembers: group.toggleMembers.filter(matches),
    }
  }).filter(group => group.radioMembers.length || group.toggleMembers.length)
}
