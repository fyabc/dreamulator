import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// The Python host owns world data. Only the small window plan / chart spec / recipe
// crosses this boundary as JSON; per-pixel tangent grids stay in numpy (parity-pinned).
const [, , core, directory] = process.argv
const entry = pathToFileURL(core)
const mod = await import(entry.href)
const { op, params } = JSON.parse(readFileSync(join(directory, 'request.json'), 'utf8'))

let result
switch (op) {
  case 'nativeSubdivisionPlan': {
    const { nativeSubdivisionPlan } = await import(new URL('./nativeScale.ts', entry).href)
    result = nativeSubdivisionPlan(params.radiusKm, params.sourceRows)
    break
  }
  case 'planSelection':
    result = mod.planSelection(params)
    break
  case 'planWindow':
    result = mod.planWindow(params)
    break
  case 'chartSpec':
    result = mod.chartSpec(params.radiusKm, params.coarseKm)
    break
  case 'repositoryWindowTiles':
    result = mod.repositoryWindowTiles(params.window, params.coarseKm)
    break
  case 'conditioningRecipe':
    result = mod.conditioningRecipe(params.tier)
    break
  case 'referenceEvaluate':
    result = mod.referenceEvaluate(params.op, params.points)
    break
  default:
    throw new Error(`Unknown TD core op: ${op}`)
}
process.stdout.write(JSON.stringify(result))
