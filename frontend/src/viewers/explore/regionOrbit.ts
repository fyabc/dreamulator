/** Frame a geographic target looking north. Regional links specify altitude
 * above sea level. Preserve it unless the terrain would eat the view. */
export async function regionOrbit(lat: number, radiusM: number, altitudeM: number,
  depression: number, groundAt: (latitude: number) => Promise<number>) {
  const read = async (latitude: number) => {
    const value = await groundAt(latitude).catch(() => NaN)
    return Number.isFinite(value) ? value : undefined
  }
  const target = await read(lat)
  const ground = target ?? 0
  const height = Math.max(altitudeM, ground + Math.max(20, altitudeM / 4))
  const overhead = { lat, height, pitch: -Math.PI / 2, ground }
  // Sine rule on the triangle formed by planet centre, camera and target.
  const sine = (radiusM + height) / (radiusM + ground) * Math.cos(depression)
  if (target == null || height >= 2_000_000 || sine >= 1) return overhead
  const arc = Math.asin(sine) - (Math.PI / 2 - depression)
  const south = lat - arc * 180 / Math.PI
  if (south <= -90) return overhead
  // Test the camera footprint and intervening relief against the sight line.
  const blocked = await Promise.all([.25, .5, .75, 1].map(async fraction => {
    const terrain = await read(lat + (south - lat) * fraction)
    const ray = (radiusM + height) * Math.cos(depression) /
      Math.cos(depression - arc * (1 - fraction)) - radiusM
    return terrain == null || terrain + 10 >= ray
  }))
  return blocked.some(Boolean) ? overhead : { lat: south, height, pitch: -depression, ground }
}
