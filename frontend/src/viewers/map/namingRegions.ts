import type { NamingView } from '../../stores/mapDisplaySettings'
import type { NamingRegion, NamingTrait } from '../../api/settlements'

type RGB = [number, number, number]
export const traditionColors: Record<NamingRegion['tradition'], RGB> = {
  fjord: [110, 180, 230], valley: [240, 141, 112], reef: [63, 204, 179],
  steppe: [224, 182, 83], grove: [179, 144, 222], han: [173, 204, 103],
}

export function regionColor(region: NamingRegion): RGB {
  const rgb = traditionColors[region.tradition]
  // A stable lightness variation distinguishes local conventions within a family.
  const hash = Array.from(region.center_id).reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) >>> 0, 0)
  const shift = (hash % 7 - 3) * 10
  return rgb.map(c => Math.min(255, c + shift)) as RGB
}

export const traitColors: Record<NamingTrait, RGB> = {
  land: [154, 191, 118], mountain: [180, 142, 197], dry: [235, 172, 86], maritime: [72, 181, 218],
}

export function namingColors(regions: NamingRegion[], view: NamingView = 'local') {
  const origins = new Map<string, RGB>()
  if (view === 'origin') {
    // Golden-angle hue spacing keeps consecutive IDs visually distinct.
    const ids = [...new Set(regions.map(r => r.origin_id))].sort()
    ids.forEach((id, i) => {
      const a = i * Math.PI * (3 - Math.sqrt(5))
      const channel = (offset: number) => Math.round(144 + 75 * Math.cos(a + offset) + 15 * Math.sin(3 * a))
      origins.set(id, [channel(0), channel(2 * Math.PI / 3), channel(4 * Math.PI / 3)])
    })
  }
  const colors = new Map<number, RGB>()
  for (const region of regions) {
    const rgb = view === 'trait' && region.origin_trait ? traitColors[region.origin_trait]
      : origins.get(region.origin_id) ?? regionColor(region)
    for (const id of region.cell_ids) colors.set(id, rgb)
  }
  return colors
}
