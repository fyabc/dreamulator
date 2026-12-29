/** Shared with the 30° grid so a special parallel replaces the ordinary one. */
export function latitudeGuides(axialTiltDeg = 0) {
  const lines = new Map<number, 'grid' | 'equator' | 'tropic' | 'polar' | 'both'>()
  for (let lat = -60; lat <= 60; lat += 30) lines.set(lat, lat === 0 ? 'equator' : 'grid')
  // Retrograde axes have the same declination limits as their supplements.
  const tilt = Math.min(Math.abs(axialTiltDeg), 180 - Math.abs(axialTiltDeg))
  if (tilt > 0 && tilt < 90) {
    for (const sign of [-1, 1]) {
      lines.set(sign * tilt, 'tropic')
      lines.set(sign * (90 - tilt), tilt === 45 ? 'both' : 'polar')
    }
  }
  return Array.from(lines, ([lat, kind]) => {
    const dash = kind === 'tropic' ? 12 : kind === 'polar' ? 4 : kind === 'both' ? 8 : 0
    return { lat, kind, dash, gap: dash ? 5 : 0 }
  })
}
