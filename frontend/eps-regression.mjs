import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { epsCandidateVersion, startEpsPreviewServer } from './eps-preview.mjs'

const { positionals: [candidatePath, ...extra], values: options } = parseArgs({ allowPositionals: true, options: {
  swiftshader: { type: 'boolean' }, 'require-hardware': { type: 'boolean' }, fixture: { type: 'string' },
  'fields-output': { type: 'string' },
} })
if (!candidatePath || extra.length || (options.swiftshader && options['require-hardware'])) {
  throw new Error('Usage: node frontend/eps-regression.mjs <pinned WebEPS checkout> [--swiftshader | --require-hardware] [--fixture DIR] [--fields-output FILE]')
}
const fieldsOutput = options['fields-output'] && resolve(options['fields-output'])
const candidate = resolve(candidatePath)
const frontend = fileURLToPath(new URL('.', import.meta.url))
const requirePlaywright = createRequire(join(resolve(process.env.EPS_PLAYWRIGHT_ROOT ?? frontend), 'package.json'))
const { chromium } = requirePlaywright('playwright')
const base = '/eps-regression/'
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const files = (await readdir(join(candidate, 'src'), { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile())
  .map(entry => relative(candidate, join(entry.parentPath, entry.name)).split(sep).join('/'))
  .sort()
const sourceDigest = sha256((await Promise.all(files.map(async file =>
  `${sha256(await readFile(join(candidate, file)))}  ${file}\n`))).join(''))
if (sourceDigest !== 'afd71f7ff74212fcb07c6059dd72128fb2a95a246136f970a589923ada194ca5') {
  throw new Error(`WebEPS src does not match ${epsCandidateVersion}: ${sourceDigest}`)
}

const start = 11_520
const end = start + 960
const checkpoints = [start, start + 4, start + 24, end - 1, end]
const namelist = (group, entries) => [`&${group}_nl`, ...Object.entries(entries).map(([key, value]) => `${key} = ${value}`), '/END'].join('\n')
const defaultNamelists = {
  plasim_namelist: namelist('plasim', { SEED: 1, KICK: 1, NAQUA: 0, N_START_YEAR: 1, N_DAYS_PER_YEAR: 360, MPSTEP: 45 }),
  planet_namelist: namelist('planet', { ECCEN: 0, OBLIQ: 0, NFIXORB: 1, SIDEREAL_YEAR: 31_104_000, GSOL0: 1361 }),
}
const fixture = options.fixture && resolve(options.fixture)
const inputs = fixture ? Object.fromEntries(await Promise.all((await readdir(fixture)).sort()
  .filter(name => /^(?:\w+_namelist|N032_surf_\d{4}\.sra)$/.test(name))
  .map(async name => [name, await readFile(join(fixture, name), 'utf8')]))) : defaultNamelists
const namelists = Object.fromEntries(Object.entries(inputs).filter(([name]) => name.endsWith('_namelist')))
const surfaceFiles = fixture ? Object.fromEntries(Object.entries(inputs).filter(([name]) => name.endsWith('.sra'))) : undefined
if (surfaceFiles && (!surfaceFiles['N032_surf_0129.sra'] || !surfaceFiles['N032_surf_0172.sra'])) {
  throw new Error('A mixed T21 fixture must provide N032_surf_0129.sra and N032_surf_0172.sra')
}

const observation = {
  name: 'eps-regression-observe-sampling',
  enforce: 'pre',
  transform(code, id) {
    const path = id.split('?')[0].replaceAll('\\', '/')
    if (path.endsWith('/gcm/snapshot/index.ts')) {
      const count = 'count: GCM_FIELDS.fieldCount(levels as GcmLayerCount),'
      const shader = 'PRECIPITATION.SATURATION_CODE, packCode'
      if (![count, shader].every(anchor => code.includes(anchor))) throw new Error('EPS snapshot probe points changed')
      return code.replace(count, count.replace(',', ' + 2,'))
        .replace(shader, `${shader}.replace('let lowest = NLEV - 1u;', \`
          put(51u + 5u * NLEV, h, state[YSST + h]);
          put(52u + 5u * NLEV, h, state[YMLD + h]);
          let lowest = NLEV - 1u;
        \`)`)
    }
    if (!path.endsWith('/runner/webgpu/gcm.worker.ts')) return
    const beforeAccumulation = 'let closed = false'
    const progress = 'latest: snapshots[snapshots.length - 1],'
    const deviceLabel = '[adapter.vendor, adapter.architecture].filter(Boolean).join(" ") ||\n\t\t\t\t"WebGPU"'
    const frame = 'values: data.slice(i * floats, (i + 1) * floats),'
    if (![beforeAccumulation, progress, deviceLabel, frame].every(anchor => code.includes(anchor))) {
      throw new Error('EPS observation points changed')
    }
    return code.replace(deviceLabel, `JSON.stringify({ vendor: adapter.vendor, architecture: adapter.architecture,
      device: adapter.device, description: adapter.description, isFallbackAdapter: adapter.isFallbackAdapter })`)
      .replace(frame, `values: data.slice(i * floats, (i + 1) * floats - 2 * context.state.dimensions.latitudes * context.state.dimensions.longitudes),`)
      .replace(beforeAccumulation, `const observedMonth = averager.current\n\t\t${beforeAccumulation}`)
      .replace(progress, `${progress}
        observation: {
          steps: snapshots.map(snapshot => snapshot.step),
          checkpoints: snapshots.flatMap((snapshot, index) => ${JSON.stringify(checkpoints)}.includes(snapshot.step)
            ? [{ ...snapshot, ocean: data.slice(index * floats + snapshot.values.length, (index + 1) * floats) }] : []),
          closedSamples: closed ? observedMonth?.samples : null,
        },`)
  },
}

const extraArgs = JSON.parse(process.env.EPS_CHROMIUM_ARGS ?? '[]')
if (!Array.isArray(extraArgs) || extraArgs.some(arg => typeof arg !== 'string')) {
  throw new Error('EPS_CHROMIUM_ARGS must be a JSON array of Chromium flags')
}
const timeoutMs = Number(process.env.EPS_RUN_TIMEOUT_MS ?? 180_000)
if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid EPS_RUN_TIMEOUT_MS')

process.chdir(frontend)
const { app, close } = await startEpsPreviewServer({ candidate, namelists, surfaceFiles, base, host: '127.0.0.1', port: 0,
  solverPlugins: [observation] })
let browser
try {
  browser = await chromium.launch({ channel: 'chromium', timeout: 30_000, args: [
    '--enable-unsafe-webgpu',
    ...(options.swiftshader ? ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--enable-dawn-features=allow_unsafe_apis'] : []),
    ...extraArgs,
  ] })
  const page = await browser.newPage()
  page.on('pageerror', error => console.error(error))
  page.on('console', message => { if (message.type() === 'error') console.error(message.text()) })
  await page.exposeFunction('epsRegressionPhase', message => console.error(message))
  const origin = `http://127.0.0.1:${app.httpServer.address().port}`
  const url = `${origin}${base}isolated-test`
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>EPS regression</title>' }))
  await page.goto(url, { timeout: 30_000 })
  const result = await page.evaluate(async ({ base, ...options }) => {
    const { compareEpsRuns } = await import(`${base}eps-regression-browser.mjs`)
    return compareEpsRuns({ base, ...options })
  }, { base, namelists, surfaceFiles, start, end, checkpoints, timeoutMs,
    requireHardware: Boolean(options['require-hardware']), includeFields: Boolean(fieldsOutput) })
  const { fields, ...report } = result
  if (fieldsOutput) await writeFile(fieldsOutput, `${JSON.stringify(fields)}\n`, { encoding: 'utf8', flag: 'wx' })
  console.log(JSON.stringify({ solver: epsCandidateVersion, sourceDigest, inputDigest: sha256(JSON.stringify(inputs)), chromium: browser.version(),
    requestedBackend: options.swiftshader ? 'swiftshader' : options['require-hardware'] ? 'hardware' : 'default', ...report }, null, 2))
} finally {
  try {
    await browser?.close()
  } finally {
    await close()
  }
}
