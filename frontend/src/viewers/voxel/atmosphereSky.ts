/**
 * Sky and fog colours tied to the planet's atmosphere. Surface pressure is the
 * Rayleigh optical-depth proxy: an Earth-like 1 atm gives the daylight blue
 * horizon, thin air fades toward space black, and zero pressure is space. This
 * is the same atmosphere-driven family as the globe rim (todo 15), kept as a
 * cheap saturating scattering proxy rather than a full spectral model.
 */

import * as THREE from 'three'

const SPACE = new THREE.Color('#030308')
const HORIZON = new THREE.Color('#b8d4e8')
const ZENITH = new THREE.Color('#2f6fd0')

/** Scattering mix in [0,1] from surface pressure in atmospheres (Earth = 1). */
export function scatteringMix(pressureAtm: number | undefined): number {
  const tau = Math.max(0, pressureAtm ?? 1)
  return 1 - Math.exp(-tau * 1.2)
}

/** Horizon haze colour: space black blends toward daylight blue with pressure. */
export function horizonColor(pressureAtm: number | undefined): THREE.Color {
  return SPACE.clone().lerp(HORIZON, scatteringMix(pressureAtm))
}

/** Zenith sky colour: space black blends toward Rayleigh blue with pressure. */
export function zenithColor(pressureAtm: number | undefined): THREE.Color {
  return SPACE.clone().lerp(ZENITH, scatteringMix(pressureAtm))
}
