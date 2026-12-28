export const worldOverviewPath = (id: string) => `/worlds/${encodeURIComponent(id)}`

/** New map visits start on the globe. Explicit projections and saved views keep their own routes. */
export function worldMapPath(world: string, planet?: string | null) {
  return worldOverviewPath(world) + '/globe' + (planet ? '/' + encodeURIComponent(planet) : '')
}

export function mapExportPath(world: string, planet: string, branch: string | null) {
  const search = new URLSearchParams({ export: 'map', layer: 'terrain', result: 'official' })
  if (branch) search.set('branch', branch)
  return worldMapPath(world, planet) + '?' + search
}

export function routePlanetId(view?: string, id?: string) {
  return view === 'map' || view === 'globe' || view === 'explore' ? id : undefined
}
