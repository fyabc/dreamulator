// Synchronous texture bakes run only after the diagnostic controls are ready.
// Keep the immutable observation grids in their own chunk, shared by both views.
type Observations = typeof import('./spatialReference')
let observations: Observations | undefined

export async function loadEarthReference() {
  observations = await import('./spatialReference')
  return observations
}

export function earthReference() {
  if (!observations) throw new Error('Earth diagnostics require the observation grids')
  return observations
}
