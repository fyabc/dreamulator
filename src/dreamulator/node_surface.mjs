import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Parity bridge for the client surface composer. Only small fixture rasters
// cross this boundary as JSON; the interactive hot path stays in the browser.
const [, , core, directory] = process.argv
const entry = pathToFileURL(core)
const mod = await import(entry.href)
const { op, params } = JSON.parse(readFileSync(join(directory, 'request.json'), 'utf8'))

let result
switch (op) {
  case 'composeSurface':
    result = { rgba: Array.from(mod.composeSurface(params)) }
    break
  case 'biomeRgb':
    result = { names: params.names.map(name => mod.satelliteBiomeRgb(name, params.tables)) }
    break
  default:
    throw new Error(`Unknown surface composer op: ${op}`)
}
process.stdout.write(JSON.stringify(result))