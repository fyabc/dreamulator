import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createServer } from 'vite'
import { aquaplanetEngineDigest, openAquaplanetCheckpointStore } from './eps-aquaplanet-checkpoint.mjs'
import { buildEpsWorkerBundle } from './eps-worker-bundle-audit.mjs'

const { values: options } = parseArgs({ options: {
  swiftshader: { type: 'boolean' }, 'require-hardware': { type: 'boolean' },
  spectral: { type: 'boolean' }, vector: { type: 'boolean' }, coupled: { type: 'boolean' }, live: { type: 'boolean' },
  moist: { type: 'boolean' }, radiative: { type: 'boolean' }, 'slab-ocean': { type: 'boolean' },
  'cloud-longwave': { type: 'boolean' }, 'cloud-radiation': { type: 'boolean' }, 'stratiform-cloud': { type: 'boolean' },
  'cumulus-convection': { type: 'boolean' }, 'cold-sea-ice': { type: 'boolean' }, 'mixed-surface': { type: 'boolean' },
  'cpu-spectral': { type: 'boolean' }, 'gpu-spectral-group': { type: 'string' },
  days: { type: 'string' }, 'step-s': { type: 'string' }, 'checkpoint-dir': { type: 'string' }, 'native-comparison': { type: 'boolean' },
  'sea-ice': { type: 'boolean' }, snow: { type: 'boolean' }, 'precipitation-evaporation': { type: 'boolean' },
  'no-precipitation-evaporation': { type: 'boolean' },
  'reconstruct-vertical-vapor': { type: 'boolean' },
  'coupled-spectral-vapor': { type: 'boolean' },
  'stock-alignment': { type: 'boolean' },
  'stock-step': { type: 'string' },
  'stock-steps': { type: 'string' },
  'stock-days': { type: 'string' },
  'vertical-momentum-mixing': { type: 'boolean' },
  'shallow-convection': { type: 'boolean' },
  'dry-convective-adjustment': { type: 'boolean' },
  'flat-cloud-threshold': { type: 'boolean' },
  'radiation-pre-wet-thermodynamics': { type: 'boolean' },
  'cloud-optics-fit': { type: 'string' },
  'synthetic-terrain': { type: 'boolean' },
  'surface-boundary': { type: 'string' },
  'seasonal-comparison': { type: 'string' },
} })
const stockStepPath = options['stock-step']
if (stockStepPath !== undefined && Object.keys(options).some(name =>
  !['stock-step', 'stock-steps', 'stock-days', 'checkpoint-dir', 'require-hardware'].includes(name))) {
  throw new Error('--stock-step runs only the stock-coupled probe; do not use historical integration options')
}
const stockBytes = stockStepPath === undefined ? undefined : await readFile(stockStepPath)
const stockStep = stockBytes === undefined ? undefined : JSON.parse(stockBytes.toString('utf8'))
if (stockStepPath !== undefined && (!stockStep || !['cold', 'warm', 'resume'].includes(stockStep.start))) {
  throw new Error('A stock coupled step request must select a cold, warm or checkpoint resume start')
}
const stockSteps = options['stock-steps'] === undefined ? undefined : Number(options['stock-steps'])
const stockDays = options['stock-days'] === undefined ? undefined : Number(options['stock-days'])
if (stockSteps !== undefined && (!stockStep || stockDays !== undefined || !Number.isSafeInteger(stockSteps) || stockSteps < 1 || stockSteps > 4096)) {
  throw new Error('--stock-steps requires --stock-step and 1 to 4096 steps, with no --stock-days')
}
if (stockDays !== undefined && (!stockStep || stockStep.start === 'resume' || !options['checkpoint-dir']
  || !Number.isSafeInteger(stockDays) || stockDays < 1 || !Number.isSafeInteger(stockDays * 86_400))) {
  throw new Error('--stock-days requires an initial cold or warm request, a positive day target and --checkpoint-dir')
}
if (options.swiftshader && options['require-hardware']) throw new Error('Select either SwiftShader or hardware')
const suites = ['spectral', 'vector', 'coupled', 'live', 'moist', 'radiative', 'slab-ocean', 'cloud-longwave', 'cloud-radiation',
  'stratiform-cloud', 'cumulus-convection', 'cold-sea-ice', 'mixed-surface'].filter(name => options[name])
if (suites.length > 1) throw new Error('Select one EPS probe suite at a time')
const suite = options.spectral ? 'scalar' : suites[0] ?? 'gravity'
const syntheticTerrain = options['synthetic-terrain'] === true
if (syntheticTerrain && suite !== 'coupled') throw new Error('--synthetic-terrain requires --coupled')
const boundaryPath = options['surface-boundary']
if (boundaryPath !== undefined && suite !== 'mixed-surface') throw new Error('--surface-boundary requires --mixed-surface')
const boundaryBytes = boundaryPath === undefined ? undefined : await readFile(boundaryPath)
const sharedBoundary = boundaryBytes === undefined ? undefined : JSON.parse(boundaryBytes.toString('utf-8'))
const sharedBoundarySha256 = boundaryBytes && createHash('sha256').update(boundaryBytes).digest('hex')
const seasonalPath = options['seasonal-comparison']
if (seasonalPath !== undefined && !sharedBoundarySha256) throw new Error('--seasonal-comparison requires --mixed-surface and --surface-boundary')
const seasonalBytes = seasonalPath === undefined ? undefined : await readFile(seasonalPath)
const seasonalInput = seasonalBytes === undefined ? undefined : JSON.parse(seasonalBytes.toString('utf-8'))
const seasonalComparisonSha256 = seasonalBytes && createHash('sha256').update(seasonalBytes).digest('hex')
const gpuSpectralGroup = options['gpu-spectral-group']
if (gpuSpectralGroup !== undefined && !['scalar', 'vector'].includes(gpuSpectralGroup)) throw new Error('Expected scalar or vector GPU spectral group')
if (options['cpu-spectral'] && gpuSpectralGroup) throw new Error('Select only one spectral diagnostic mode')
if ((options['cpu-spectral'] || gpuSpectralGroup) && suite !== 'cumulus-convection' && seasonalPath === undefined) {
  throw new Error('Spectral diagnostic modes require --cumulus-convection or --seasonal-comparison')
}
const days = options.days === undefined ? undefined : Number(options.days)
if (days !== undefined && ((suite !== 'cumulus-convection' && seasonalPath === undefined) || !Number.isInteger(days) || days < 1 || days > 365)) {
  throw new Error('--days requires --cumulus-convection or --seasonal-comparison and an integer from 1 to 365')
}
const nativeComparison = options['native-comparison'] === true
if (nativeComparison && (suite !== 'cumulus-convection' || days === undefined)) throw new Error('--native-comparison requires --cumulus-convection and --days')
const flatCloudThreshold = options['flat-cloud-threshold'] === true
if (flatCloudThreshold && !nativeComparison) throw new Error('--flat-cloud-threshold requires --native-comparison')
const reconstructVerticalVapor = options['reconstruct-vertical-vapor'] === true
if (reconstructVerticalVapor && !nativeComparison) throw new Error('--reconstruct-vertical-vapor requires --native-comparison')
const stockRadiationOrder = options['stock-alignment'] === true
if (stockRadiationOrder && (seasonalPath === undefined || options['radiation-pre-wet-thermodynamics'] || flatCloudThreshold)) {
  throw new Error('--stock-alignment requires --seasonal-comparison and cannot use pre-wet or flat-cloud ablations')
}
const coupledSpectralVapor = stockRadiationOrder || options['coupled-spectral-vapor'] === true
if (coupledSpectralVapor && (days === undefined || reconstructVerticalVapor || options['cpu-spectral'] || gpuSpectralGroup)) {
  throw new Error('--coupled-spectral-vapor requires --days and the complete WebGPU spectral path')
}
const verticalMomentumMixing = options['vertical-momentum-mixing'] === true
if (verticalMomentumMixing && !nativeComparison && seasonalPath === undefined) {
  throw new Error('--vertical-momentum-mixing requires --native-comparison or --seasonal-comparison')
}
const shallowConvection = options['shallow-convection'] === true
if (shallowConvection && suite !== 'cumulus-convection' && seasonalPath === undefined) {
  throw new Error('--shallow-convection requires --cumulus-convection or --seasonal-comparison')
}
const dryConvectiveAdjustment = options['dry-convective-adjustment'] === true
if (dryConvectiveAdjustment && suite !== 'cumulus-convection' && seasonalPath === undefined) {
  throw new Error('--dry-convective-adjustment requires --cumulus-convection or --seasonal-comparison')
}
const radiationPreWetThermodynamics = options['radiation-pre-wet-thermodynamics'] === true
if (radiationPreWetThermodynamics && suite !== 'cumulus-convection' && seasonalPath === undefined) {
  throw new Error('--radiation-pre-wet-thermodynamics requires --cumulus-convection or --seasonal-comparison')
}
const cloudOpticsPath = options['cloud-optics-fit']
let cloudOpticsFit
if (cloudOpticsPath !== undefined) {
  if (suite !== 'cumulus-convection' && seasonalPath === undefined) {
    throw new Error('--cloud-optics-fit requires --cumulus-convection or --seasonal-comparison')
  }
  const fit = JSON.parse(await readFile(cloudOpticsPath, 'utf-8'))
  const keys = ['visibleBackscatter', 'nearInfraredBackscatter', 'nearInfraredAbsorption']
  if (!fit || typeof fit !== 'object' || Object.keys(fit).length !== keys.length
    || !keys.every(key => Number.isFinite(fit[key]) && fit[key] >= 0 && fit[key] <= 1)) {
    throw new Error('--cloud-optics-fit requires exactly three numerical coefficients between zero and one')
  }
  cloudOpticsFit = Object.fromEntries(keys.map(key => [key, fit[key]]))
}
if (options['no-precipitation-evaporation'] && (!nativeComparison || options['precipitation-evaporation'])) {
  throw new Error('--no-precipitation-evaporation is only for the native-comparison ablation')
}
const stockSeasonalStepS = seasonalInput?.stockCalendar?.stepS
const stepS = options['step-s'] === undefined ? stockSeasonalStepS : Number(options['step-s'])
if (seasonalPath !== undefined && (![450, 900].includes(stockSeasonalStepS) || stepS !== stockSeasonalStepS)) {
  throw new Error('Seasonal comparison needs a stock calendar at the requested 450 or 900 s time step')
}
if (stepS !== undefined && (![450, 900].includes(stepS) || (days === undefined && seasonalPath === undefined))) {
  throw new Error('--step-s requires --days or --seasonal-comparison, and either 450 or 900')
}
const checkpointDirectory = options['checkpoint-dir']
if (checkpointDirectory !== undefined && stockDays === undefined && (checkpointDirectory.length === 0 || stepS === undefined || days === undefined)) {
  throw new Error('--checkpoint-dir requires --days, --step-s and a directory')
}
if (options['sea-ice'] && days === undefined) throw new Error('--sea-ice requires --cumulus-convection and --days')
if (options.snow && !options['sea-ice'] && !nativeComparison) throw new Error('--snow requires --sea-ice')
if (options['precipitation-evaporation'] && !['cumulus-convection', 'cold-sea-ice'].includes(suite)) {
  throw new Error('--precipitation-evaporation requires --cumulus-convection or --cold-sea-ice')
}
const args = JSON.parse(process.env.EPS_CHROMIUM_ARGS ?? '[]')
if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
  throw new Error('EPS_CHROMIUM_ARGS must be a JSON array of Chromium flags')
}
const frontend = fileURLToPath(new URL('.', import.meta.url))
const requirePlaywright = createRequire(join(resolve(process.env.EPS_PLAYWRIGHT_ROOT ?? frontend), 'package.json'))
const { chromium } = requirePlaywright('playwright')
const stockBuild = stockStep && await buildEpsWorkerBundle(frontend)
const workerBuildPath = '/eps-worker-build'
const stockEntry = stockBuild?.audit.chunks.find(chunk => chunk.entry === 'stockCoupled')?.file
if (stockStep && !stockEntry) throw new Error('Missing stock worker in audited build')
const stockWorkerUrl = stockEntry && `${workerBuildPath}/${stockEntry}`
const workerBuild = stockBuild && { entry: stockEntry, sha256: stockBuild.sha256, viteVersion: stockBuild.audit.viteVersion }
const server = await createServer({
  configFile: false, root: frontend, publicDir: false, appType: 'custom',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
  plugins: [{
    name: 'eps-dry-webgpu-probe',
    configureServer(vite) {
      if (stockBuild) vite.middlewares.use(workerBuildPath, (request, response) => {
        const bytes = stockBuild.assets.get(request.url?.slice(1))
        if (!bytes) { response.statusCode = 404; response.end(); return }
        response.setHeader('Content-Type', 'text/javascript; charset=utf-8')
        response.end(bytes)
      })
      vite.middlewares.use('/eps-dry-webgpu', (_request, response) => {
        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.end('<!doctype html><title>EPS dry WebGPU check</title>')
      })
    },
  }],
})
const http = createHttpServer(server.middlewares)
let browser
try {
  await new Promise((done, fail) => {
    http.once('error', fail)
    http.listen(0, '127.0.0.1', done)
  })
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Probe server did not start')
  const swiftshader = options.swiftshader === true
  browser = await chromium.launch({
    channel: 'chromium', timeout: 30_000,
    ignoreDefaultArgs: swiftshader ? [] : ['--enable-unsafe-swiftshader'],
    args: ['--enable-unsafe-webgpu', ...(swiftshader ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'] : []), ...args],
  })
  const page = await browser.newPage()
  await page.goto(`http://127.0.0.1:${address.port}/eps-dry-webgpu`, { timeout: 10_000 })
  const settings = { hardware: options['require-hardware'] === true, software: swiftshader, suite,
    cpuSpectral: options['cpu-spectral'] === true, gpuSpectralGroup, days,
    reconstructVerticalVapor, verticalMomentumMixing, syntheticTerrain, sharedBoundary, sharedBoundarySha256, seasonalInput,
    ...(coupledSpectralVapor ? { coupledSpectralVapor } : {}),
    ...(stockRadiationOrder ? { stockRadiationOrder } : {}),
    ...(shallowConvection ? { shallowConvection } : {}),
    ...(dryConvectiveAdjustment ? { dryConvectiveAdjustment } : {}),
    ...(flatCloudThreshold ? { flatCloudThreshold } : {}),
    ...(radiationPreWetThermodynamics ? { radiationPreWetThermodynamics } : {}),
    ...(cloudOpticsFit ? { cloudOpticsFit } : {}),
    seaIce: seasonalPath !== undefined || nativeComparison || options['sea-ice'] === true,
    snow: seasonalPath !== undefined || nativeComparison || options.snow === true,
    precipitationEvaporation: seasonalPath !== undefined || (nativeComparison && !options['no-precipitation-evaporation']) || options['precipitation-evaporation'] === true,
    aquaplanetStartup: nativeComparison ? 'native-comparison' : 'warm-screen' }
  const environment = { browser: browser.version(), launchArgs: args, endianness: new Uint8Array(Uint16Array.of(1).buffer)[0] }
  const stockComparison = stockDays === undefined ? undefined : JSON.parse(stockStep.comparison)
  const integrationPlan = stockComparison ? {
    ...environment, mode: 'stock-coupled', engine: await aquaplanetEngineDigest(frontend),
    workerBuild,
    requestSha256: createHash('sha256').update(stockBytes).digest('hex'), stepS: stockComparison.clock.nominalStepS,
  } : days === undefined ? undefined : {
    ...environment,
    engine: await aquaplanetEngineDigest(frontend), stepS, ...settings, days: undefined,
    sharedBoundary: undefined, seasonalInput: undefined, seasonalComparisonSha256,
  }
  const dayStore = checkpointDirectory && await openAquaplanetCheckpointStore(resolve(checkpointDirectory), integrationPlan)
  if (dayStore) await page.exposeFunction('saveEpsAquaplanetDay', dayStore.saveDay)
  const stockRequest = stockStep && { ...stockStep, run: stockDays === undefined ? { steps: stockSteps ?? 1 }
    : { days: stockDays, savedDay: dayStore.savedDay, savedCheckpoint: dayStore.checkpointText, adapter: dayStore.checkpointAdapter } }
  if (days !== undefined) page.on('console', message => {
    if (message.text().startsWith('EPS aquaplanet ')) console.error(message.text())
  })
  const report = suite === 'live' ? await page.evaluate(async settings => {
    const { exerciseDryLiveWorker } = await import('/src/eps/dryLiveProbe.ts')
    return exerciseDryLiveWorker(settings)
  }, settings) : await page.evaluate(settings => new Promise((done, fail) => {
    const worker = new Worker(settings.stockWorkerUrl ?? '/src/eps/dryWebGpuProbe.worker.ts', { type: 'module' })
    const finish = () => { clearTimeout(timer); worker.terminate() }
    const timeoutMs = settings.stockStep?.run?.days !== undefined ? 900_000 : settings.stockStep?.run?.steps > 1 ? 600_000
      : settings.days !== undefined ? 120_000 + settings.days * 900_000
      : ['coupled', 'moist', 'radiative', 'slab-ocean', 'cloud-longwave', 'cloud-radiation', 'stratiform-cloud',
        'cumulus-convection', 'cold-sea-ice', 'mixed-surface'].includes(settings.suite) ? 240_000 : 90_000
    const timeout = () => { finish(); fail(new Error('EPS WebGPU check timed out')) }
    let timer = setTimeout(timeout, timeoutMs)
    worker.onerror = event => { finish(); fail(new Error(event.message || 'Unable to start dry WebGPU worker')) }
    worker.onmessage = ({ data, ports }) => {
      if (data.checkpointText && ports[0]) {
        window.saveEpsAquaplanetDay(data).then(() => {
          if (settings.stockStep) { clearTimeout(timer); timer = setTimeout(timeout, timeoutMs) }
          ports[0].postMessage(null)
          ports[0].close()
        }, error => { finish(); fail(error) })
        return
      }
      finish()
      if (data.error) fail(new Error(data.error))
      else done(settings.stockStep ? data : data.report)
    }
    worker.postMessage(settings.stockStep ?? settings)
  }), { ...settings, stockStep: stockRequest, stockWorkerUrl, stepS, persistDays: Boolean(dayStore),
    checkpointText: stockRequest ? undefined : dayStore?.checkpointText, checkpointAdapter: stockRequest ? undefined : dayStore?.checkpointAdapter })
  console.log(JSON.stringify({ browser: browser.version(), ...report,
    ...(workerBuild ? { workerBuild } : {}),
    ...(integrationPlan ? { integrationPlan } : {}),
    ...(sharedBoundarySha256 ? { sharedBoundarySha256 } : {}),
    ...(seasonalComparisonSha256 ? { seasonalComparisonSha256 } : {}) }, null, 2))
} finally {
  try {
    await browser?.close()
  } finally {
    await Promise.all([server.close(), new Promise(done => http.close(done))])
  }
}
