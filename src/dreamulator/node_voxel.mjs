import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The Python host owns the window rasters. Only scalar references and VXC1
// cross-decode cross this boundary as JSON; the 16M-column hot path stays in numpy.
const [, , core, directory] = process.argv
const entry = pathToFileURL(core)
const mod = await import(entry.href)
const { op, params } = JSON.parse(readFileSync(join(directory, 'request.json'), 'utf8'))

let result
switch (op) {
  case 'referenceEvaluate':
    result = mod.referenceEvaluate(params.op, params.points)
    break
  case 'decodeChunkBase64':
    result = mod.decodeChunkBase64(params.b64)
    break
  case 'decodeOverviewBase64':
    result = mod.decodeOverviewBase64(params.b64)
    break
  case 'chunkFields':
    result = mod.chunkFieldsRef(params)
    break
  default:
    throw new Error(`Unknown voxel core op: ${op}`)
}
process.stdout.write(JSON.stringify(result))