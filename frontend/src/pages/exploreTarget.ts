/** Resolve the explorer world and planet from the route path or query fallback. */
export function resolveExploreTarget(
  route: { worldName?: string; planetId?: string },
  search: Pick<URLSearchParams, 'get'>,
): { world: string; planet: string } {
  return {
    world: route.worldName || search.get('world') || '',
    planet: route.planetId || search.get('planet') || '',
  }
}
