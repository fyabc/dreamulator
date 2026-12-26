import { expect, it, vi } from 'vitest'
import type { GalaxyNeighborhood } from '../api/client'
import { buildGalaxy, buildNeighborhood, KPC_TO_UNITS, LY_TO_UNITS, overviewUnitsPerKpc } from './cosmicGeometry'
import { createGalaxy } from './galaxy/galaxy'
import { Mesh, Points } from 'three'
import { temperatureToColor } from './utils/starColor'

const data: GalaxyNeighborhood = {
  schema_version: 'galaxy-neighborhood-v1', seed: 42, radius_ly: 20,
  galaxy: {
    name: 'Test', morphology: 'spiral', arm_count: 4, disk_radius_kpc: 16, bulge_radius_kpc: 2,
    host_galactocentric_kpc: 8, host_azimuth_deg: 90, host_z_kpc: 0.1, arm_pitch_deg: 12,
  },
  host_star_name: 'Host', host_spectral_class: 'K',
  neighbors: [{
    id: 'near', name: 'Near', spectral_class: 'G', mass_solar: 1, luminosity_solar: 1,
    abs_magnitude: 4.8, apparent_magnitude: 1.7, distance_ly: 5, x_ly: 3, y_ly: 0, z_ly: 4,
    ra_deg: 0, dec_deg: 0, color_hex: '#fff',
  }],
}

it('keeps the same host origin at different particle budgets and neighborhood scales', () => {
  const a = buildGalaxy(data, 100)
  const b = buildGalaxy(data)
  expect(a.galCenterOffset).toEqual(b.galCenterOffset)
  expect(a.galCenterOffset[0]).toBeCloseTo(0)
  expect(a.galCenterOffset[1]).toBeCloseTo(-.1 * KPC_TO_UNITS)
  expect(a.galCenterOffset[2]).toBeCloseTo(-8 * KPC_TO_UNITS)
  expect(b.galGeo.attributes.position.count).toBe(12000)
  expect(a.galGeo.attributes.position.array).toEqual(buildGalaxy(data, 100).galGeo.attributes.position.array)
  const { nbGeo } = buildNeighborhood(data)
  expect(Array.from(nbGeo.attributes.position.array)).toEqual([3 * LY_TO_UNITS, 4 * LY_TO_UNITS, 0])
})

it('preserves fitted display RGB bytes through Three linear colour storage', () => {
  expect(temperatureToColor(4000).getHexString()).toBe('ffcea6')
})

it('shares the host, disk, star geometry and fade controls across two rendering budgets', () => {
  const overview = createGalaxy(data, 'interactive')
  const film = createGalaxy(data, 'film')
  expect(overview.center).toEqual(film.center)
  expect(overview.radius).toEqual(film.radius)
  const scale = overviewUnitsPerKpc(data) / KPC_TO_UNITS
  expect(overview.center.z * scale / overviewUnitsPerKpc(data)).toBeCloseTo(-8)
  for (const [index, galaxy] of [overview, film].entries()) {
    const [disk, mist, stars] = galaxy.group.children
    if (!(disk instanceof Mesh && mist instanceof Points && stars instanceof Points)) throw Error('Missing layer')
    expect(mist.geometry).toBe(stars.geometry)
    expect(mist.geometry.attributes.position.count).toBe([28000, 280000][index])
    const mask = disk.material.uniforms.density.value
    expect(mask.image.width).toBe([256, 1024][index])
    expect(mask.image.data.some((v: number) => v > 0)).toBe(true)
    galaxy.setOpacity(0, .5, 1)
    expect(disk.visible).toBe(false)
    expect(mist.material.uniforms.fade.value).toBe(.5)
    const release = vi.spyOn(mask, 'dispose')
    const freeGeometry = vi.spyOn(stars.geometry, 'dispose')
    galaxy.dispose()
    expect(release).toHaveBeenCalledOnce()
    expect(freeGeometry).toHaveBeenCalledOnce()
  }
})

it('leaves spiral arms and disk dust out of elliptical galaxies', () => {
  const galaxy = createGalaxy({ ...data, galaxy: { ...data.galaxy, morphology: 'elliptical' } }, 'interactive')
  expect(galaxy.group.children).toHaveLength(2)
  expect(galaxy.group.children.every(c => c instanceof Points)).toBe(true)
  galaxy.dispose()
})
