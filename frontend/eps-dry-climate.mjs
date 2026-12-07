import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { deserialize, serialize } from 'node:v8'
import { createServer } from 'vite'

const root = dirname(fileURLToPath(import.meta.url))
const format = 'dreamulator-held-suarez-checkpoint-v1'

function solverFingerprint() {
  const hash = createHash('sha256')
  for (const file of ['dryCore', 'gravityWaves', 'sigmaColumn', 'spectralTransform', 'heldSuarez', 'heldSuarezClimate']) {
    hash.update(file).update('\0').update(readFileSync(resolve(root, `src/eps/${file}.ts`))).update('\0')
  }
  return hash.digest('hex')
}

function writeCheckpoint(path, checkpoint) {
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, serialize(checkpoint), { flag: 'wx' })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    days: { type: 'string', default: '1200' }, 'spinup-days': { type: 'string', default: '200' },
    'window-days': { type: 'string', default: '200' }, 'step-seconds': { type: 'string', default: '900' },
    'until-day': { type: 'string' }, 'checkpoint-days': { type: 'string', default: '5' },
    checkpoint: { type: 'string' }, resume: { type: 'boolean', default: false },
  } })
  if (!values.checkpoint) throw new Error('Supply --checkpoint PATH to save the model state and accumulated statistics')
  const path = resolve(values.checkpoint)
  if (existsSync(path) !== values.resume) {
    throw new Error(values.resume ? 'The checkpoint does not exist' : 'The checkpoint already exists; use --resume or a new path')
  }
  const solverSha256 = solverFingerprint()
  const runtime = `${process.version}/${process.versions.v8}/${process.platform}/${process.arch}`
  const saved = values.resume ? deserialize(readFileSync(path)) : null
  if (values.resume && (saved?.format !== format || saved.solverSha256 !== solverSha256 || saved.runtime !== runtime || !saved.run)) {
    throw new Error('Checkpoint format, solver or Node runtime does not match this run')
  }
  const plan = {
    stepS: Number(values['step-seconds']), days: Number(values.days),
    spinupDays: Number(values['spinup-days']), windowDays: Number(values['window-days']),
  }
  const server = await createServer({
    root, configFile: false, logLevel: 'silent', server: { middlewareMode: true, watch: null, hmr: false },
  })
  try {
    const { BENCHMARK_DAY_S } = await server.ssrLoadModule('/src/eps/heldSuarez.ts')
    const { createHeldSuarezClimateRun, LEDGER_INTERVAL_S } = await server.ssrLoadModule('/src/eps/heldSuarezClimate.ts')
    const stopS = Number(values['until-day'] ?? plan.days) * BENCHMARK_DAY_S
    const checkpointIntervalS = Number(values['checkpoint-days']) * BENCHMARK_DAY_S
    const run = createHeldSuarezClimateRun(plan, saved?.run)
    if (!Number.isSafeInteger(stopS) || stopS < run.elapsedS || stopS > plan.days * BENCHMARK_DAY_S
      || stopS % LEDGER_INTERVAL_S !== 0 || !Number.isSafeInteger(checkpointIntervalS)
      || checkpointIntervalS <= 0 || checkpointIntervalS % BENCHMARK_DAY_S !== 0) {
      throw new RangeError('Stop on a whole model hour within the run and save at positive whole-day intervals')
    }
    mkdirSync(dirname(path), { recursive: true })
    const save = () => writeCheckpoint(path, { format, solverSha256, runtime, run: run.saveCheckpoint() })
    if (!values.resume) save()
    while (run.elapsedS < stopS) {
      const nextS = (Math.floor(run.elapsedS / checkpointIntervalS) + 1) * checkpointIntervalS
      run.advanceTo(Math.min(nextS, stopS))
      save()
      console.error(`Held–Suarez: day ${run.elapsedS / BENCHMARK_DAY_S}/${plan.days} (${plan.stepS} s)`)
    }
    const report = run.report()
    console.log(JSON.stringify({ solverSha256, runtime, ...report }, null, 2))
    if (!report.budget.massPassed) process.exitCode = 1
  } finally {
    await server.close()
  }
}

await main()
