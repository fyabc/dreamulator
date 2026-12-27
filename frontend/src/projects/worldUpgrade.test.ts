import { expect, it } from 'vitest'
import { parse } from 'yaml'
import { jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { copyBrowserWorld, type UpgradeReport, type UpgradeRequest } from './worldUpgrade'

const sky = 'layers/astronomy/input/stellar.yaml'
const terrain = 'layers/geological/input/terrain_config.yaml'
const axis = 'spin_axis_ecliptic_longitude_deg'
const phase = 'prime_meridian_phase_at_epoch_deg'

it('copies only reviewed inputs, preserves other bodies, and rejects stale or forbidden changes', async () => {
  const source = new Map([
    ['world.yaml', jsonBlob({ metadata: { name: 'source' }, seed: { seed: 0 } })],
    [sky, jsonBlob({ bodies: [{ id: 'b' }, { id: 'a', [axis]: 167 }] })],
    [terrain, new Blob(['# Authored terrain\nplates: {plate_algorithm: cortial2019, num_plates: 12}\n'])],
  ])
  const archive = await writeCreationSnapshot('source', source)
  const revision = await sha256(archive)
  const current: UpgradeReport['current'] = {
    planet: 'a', algorithm: 'cortial2019', section: 'plates', explicit: true, imported: false,
    cells: 2048, values: {}, orientation: { [axis]: 167, [phase]: null }, observer: 'planet',
  }
  const report: UpgradeReport = {
    revision, current, target: { ...current, algorithm: 'cortial2019' }, plates: 'optional',
    protected: false, options: ['orientation', 'plates'], missing: { [phase]: 0 },
  }
  const request: UpgradeRequest = { name: 'trial', template: 'earthlike', revision, options: report.options }
  const trial = await readCreationSnapshot(await copyBrowserWorld(archive, report, request))
  expect(trial.id).toBe('trial')
  expect(await trial.parse('world.yaml')).toMatchObject({ seed: { seed: 0 }, metadata: { name: 'trial' } })
  expect(parse(await trial.files.get(sky)!.text()).bodies).toEqual([{ id: 'b' }, { id: 'a', [axis]: 167, [phase]: 0 }])
  const changed = await trial.files.get(terrain)!.text()
  expect(changed).toContain('# Authored terrain')
  expect(parse(changed).plates).toEqual({ plate_algorithm: 'material', num_plates: 12 })
  expect(await sha256(archive)).toBe(revision)
  await expect(copyBrowserWorld(archive, report, { ...request, revision: 'old' })).rejects.toThrow('stale')
  await expect(copyBrowserWorld(archive, { ...report, options: [] }, request)).rejects.toThrow('invalid')
})
