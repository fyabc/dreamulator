import type { ClimateStats, ClimateSummary } from '../../api/climateSummary'
import { worldMapPath } from '../../projects/worldRoutes'

export type ClimateLayer = 'temperature' | 'precipitation' | 'koppen'

export function climateMapLink(world: string, planet: string, branch: string | null, layer: ClimateLayer) {
  const params = new URLSearchParams({ layer })
  if (branch) params.set('branch', branch)
  params.set('result', 'official')
  return worldMapPath(world, planet) + '?' + params
}

export function hasValue(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n)
}

export function hasRange(stats?: ClimateStats): stats is { min: number; max: number } {
  return hasValue(stats?.min) && hasValue(stats.max) && stats.min <= stats.max
}

export function climateClasses(classes: ClimateSummary['koppen_classes']) {
  const land = (code: string) => /^[ABCDE][a-zA-Z]{1,3}$/.test(code)
  if (Array.isArray(classes)) {
    return [...new Set(classes.filter(land))].map(code => ({ code, share: undefined }))
  }
  const counts = Object.entries(classes ?? {}).filter(([code, n]) =>
    land(code) && Number.isSafeInteger(n) && n > 0)
  const total = counts.reduce((sum, [, n]) => sum + n, 0)
  return counts.sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .map(([code, count]) => ({ code, share: count / total }))
}

export function climatePlanet(summary: ClimateSummary | null | undefined, maps: string[]) {
  const id = summary?.planet?.id
  if (id) return maps.includes(id) ? id : undefined
  return summary && maps.length === 1 ? maps[0] : undefined
}
