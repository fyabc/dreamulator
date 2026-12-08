import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { endianness } from 'node:os'

// The Python host owns world data. Only small forcing metadata and packed grid fields cross this boundary.
const [, , core, directory] = process.argv
assert(endianness() === 'LE', 'The packed climate grid requires a little-endian host')
const entry = pathToFileURL(core)
const { fastGridForcing, solveOrogenGrid } = await import(entry.href)
const forcing = JSON.parse(readFileSync(join(directory, 'forcing.json'), 'utf8'))
const bytes = Uint8Array.from(readFileSync(join(directory, 'surface.f64')))
const surface = new Float64Array(bytes.buffer)

const stageLabels = {
  initialTemperature: 'Initial temperature and ice',
  initialCirculation: 'Initial winds and ocean transport',
  coupledTemperature: 'Temperature with winds and ocean transport',
  circulation: 'Updated winds and ocean transport',
  precipitation: 'Moisture budget and precipitation',
  finalTemperature: 'Final monthly temperature',
}
const { packed, metadata } = solveOrogenGrid(fastGridForcing(forcing), surface,
  stage => process.stderr.write(`  [quick climate] ${stageLabels[stage]}\n`))
process.stderr.write(`  [quick climate] Core solved in ${metadata.seconds.toFixed(1)} s\n`)
writeFileSync(join(directory, 'climate.f32'), Buffer.from(packed.buffer))
process.stdout.write(JSON.stringify(metadata))
