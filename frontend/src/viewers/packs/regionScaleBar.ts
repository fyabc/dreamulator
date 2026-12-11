/**
 * Nice round scale bars for the region map, where one map unit is one
 * kilometre (Leaflet CRS.Simple, see packCoords.ts).
 */

const NICE = [5, 2, 1]

/** Longest "nice" bar (1/2/5 × 10^n km) that fits `maxPx` on screen. */
export function scaleBar(kmPerPx: number, maxPx = 110): { km: number; px: number } | null {
  if (!(kmPerPx > 0) || !(maxPx > 0)) return null
  const maxKm = kmPerPx * maxPx
  const magnitude = 10 ** Math.floor(Math.log10(maxKm))
  for (let exponent = 0; exponent >= -4; exponent--) {
    for (const base of NICE) {
      const km = base * magnitude * 10 ** exponent
      if (km * 1000 < 1) continue // below one metre: meaningless
      if (km / kmPerPx <= maxPx) return { km, px: km / kmPerPx }
    }
  }
  return null
}

/** Human label: metres below 1 km, otherwise kilometres without trailing zeros. */
export function scaleLabel(km: number): string {
  if (km < 1) return `${Math.round(km * 1000)} m`
  return `${Number(km.toFixed(km < 10 ? 1 : 0))} km`
}
