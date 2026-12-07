import { diagnoseEpsMonth, diagnoseSolarZenith, readT21Surface } from './eps-regression-diagnostics.mjs'

function requireEqual(actual, expected, label) {
  if (!Object.is(actual, expected)) throw new Error(`${label}: expected ${expected}, got ${actual}`)
}

function compareValues(actual, expected, label) {
  requireEqual(actual.length, expected.length, `${label} length`)
  for (let index = 0; index < expected.length; index++) {
    if (!Number.isFinite(actual[index]) || !Object.is(actual[index], expected[index])) {
      throw new Error(`${label}[${index}]: expected ${expected[index]}, got ${actual[index]}`)
    }
  }
}

function compareDate(actual, expected, label) {
  for (const key of ['year', 'month', 'day', 'hour', 'minute']) requireEqual(actual[key], expected[key], `${label} ${key}`)
}

function capture({ start, end, checkpoints, valuesPerFrame }) {
  let next = start
  let month
  const frames = new Map()
  return {
    add({ observation, averages }) {
      if (!observation) throw new Error('Worker did not report its sampling window')
      for (const step of observation.steps) requireEqual(step, next++, 'consecutive solver step')
      for (const snapshot of observation.checkpoints) {
        if (frames.has(snapshot.step)) throw new Error(`Duplicate checkpoint: ${snapshot.step}`)
        frames.set(snapshot.step, snapshot)
      }
      if (averages) {
        requireEqual(averages.months.length, 1, 'closed months')
        requireEqual(month, undefined, 'previous closed month')
        month = averages.months[0]
        requireEqual(observation.closedSamples, end - start, 'actual monthly samples')
        requireEqual(month.year, 2, 'closed year')
        requireEqual(month.month, 1, 'closed month')
        requireEqual(month.snapshot.step, end - 1, 'last monthly step')
      }
      return next > end
    },
    result() {
      if (!month) throw new Error('No monthly statistics for the requested window')
      const snapshots = checkpoints.map(step => {
        const snapshot = frames.get(step)
        if (!snapshot) throw new Error(`Missing checkpoint: ${step}`)
        return snapshot
      })
      for (const snapshot of [...snapshots, month.snapshot]) {
        requireEqual(snapshot.layers, 10, `layers at ${snapshot.step}`)
        requireEqual(snapshot.values.length, valuesPerFrame, `packed values at ${snapshot.step}`)
      }
      compareDate(snapshots[0].date, { year: 2, month: 1, day: 1, hour: 0, minute: 0 }, 'window start')
      compareDate(snapshots.at(-1).date, { year: 2, month: 2, day: 1, hour: 0, minute: 0 }, 'window end')
      return { snapshots, month: month.snapshot }
    },
  }
}

async function runArm(name, options, open) {
  const probe = capture(options)
  let close
  let timer
  let device
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${name}: timed out`)), options.timeoutMs)
      close = open({
        device(value) {
          if (options.requireHardware && JSON.parse(value).isFallbackAdapter !== false) {
            reject(new Error(`${name}: a hardware adapter was required, got ${value}`))
            return
          }
          device = value
          void window.epsRegressionPhase(`${name} loaded on ${value}`)
        },
        error: message => reject(new Error(`${name}: ${message}`)),
        progress(message) {
          try {
            if (probe.add(message)) resolve(probe.result())
          } catch (error) {
            reject(new Error(`${name}: ${error.message}`, { cause: error }))
          }
        },
      })
    })
    if (!device) throw new Error(`${name}: missing worker adapter`)
    return { ...result, device }
  } finally {
    clearTimeout(timer)
    close?.()
  }
}

export async function compareEpsRuns({ base, namelists, surfaceFiles, includeFields, ...options }) {
  const source = `${base}_eps-candidate/src/model/climate/gcm`
  const load = entry => import(/* @vite-ignore */ `${source}/${entry}`)
  const [{ GCM }, { GCM_GRID }, { GCM_BOUNDARY }, { GCM_FIELDS }, { SETUP }, { STEPPER }, { startEpsPreview }] = await Promise.all([
    load('index.ts'), load('grid/index.ts'), load('boundary/index.ts'), load('fields/index.ts'),
    load('setup/index.ts'), load('stepper/index.ts'), import('./src/playground/epsPreview.ts'),
  ])
  const grid = GCM_GRID.forLatitudes(32)
  requireEqual(grid.points, 2048, 'T21 grid point count')
  const valuesPerFrame = GCM_FIELDS.fieldCount(10) * grid.points
  const field = (snapshot, field) => GCM_FIELDS.field({ snapshot, field })
  const runOptions = { ...options, valuesPerFrame }
  const boundary = readT21Surface(surfaceFiles, grid.points)
  const boundaryFiles = surfaceFiles ?? GCM_BOUNDARY.files({ grid, ...boundary })
  const files = { ...namelists, ...boundaryFiles }
  const setup = { truncation: 21, levels: 10, namelists: files }
  const { ga, acpd, seed, mpstep } = SETUP.pumamod(setup)
  if (seed[0] === 0 || !Number.isSafeInteger(seed[0])) throw new Error('The fixture must use a fixed nonzero seed')
  requireEqual(mpstep, 45, 'fixture timestep in minutes')

  const reference = await runArm('WebEPS worker', runOptions, events => {
    const worker = new Worker(`${source}/runner/webgpu/gcm.worker.ts?worker_file&type=module`, { type: 'module' })
    worker.onerror = event => events.error(event.message || 'Worker crashed')
    worker.onmessageerror = () => events.error('Undecodable Worker payload')
    worker.onmessage = ({ data }) => {
      if (data.type === 'loaded') events.device(data.device)
      if (data.type === 'error') events.error(data.message)
      if (data.type === 'progress') events.progress(data)
    }
    worker.postMessage({ type: 'start', truncation: 21, layers: 10, files,
      config: GCM.DEFAULT_CONFIG, previousConfig: null, restart: null, averager: null,
      publishEvery: 1, startPaused: false, restoreCo2: false })
    return () => worker.terminate()
  })

  let mapFrames = 0
  let raw
  let map
  function checkMapFrame() {
    if (!map || map.frame.step + options.start !== raw?.step) return
    const { live, frame } = map
    requireEqual(live.grid.longitudeCount, grid.longitudes, 'map longitude count')
    requireEqual(live.grid.firstLongitudeDeg, 0, 'map longitude origin')
    compareValues(live.grid.latitudeCentersDeg, grid.latitudesDeg, 'map latitudes')
    requireEqual(frame.modelElapsedSeconds, (raw.step - options.start) * 2700, 'map elapsed model seconds')
    compareDate(frame.modelDate, raw.date, 'map model date')
    compareValues(frame.airTemperature2mK, field(raw, 'airTemperature'), 'map air temperature')
    compareValues(frame.lowestLayerWindEastMs, field(raw, 'windU'), 'map eastward wind')
    compareValues(frame.lowestLayerWindNorthMs, field(raw, 'windV'), 'map northward wind')
    mapFrames++
    map = undefined
  }

  const originalRequest = window.requestAnimationFrame
  const originalCancel = window.cancelAnimationFrame
  const queuedFrames = new Map()
  let frameRequestId = 0
  let progressMessages = 0
  window.requestAnimationFrame = callback => {
    queuedFrames.set(++frameRequestId, callback)
    return frameRequestId
  }
  window.cancelAnimationFrame = requestId => { queuedFrames.delete(requestId) }
  let integrated
  try {
    integrated = await runArm('Dreamulator preview', runOptions, events => startEpsPreview({
      status() {}, step() {}, device: events.device, error: events.error,
      frame(data) {
        if (map) throw new Error('Map published a frame without a matching raw step')
        map = data
        checkMapFrame()
      },
    }, message => {
      raw = message.latest
      checkMapFrame()
      if (++progressMessages % 8 === 0) {
        for (const [requestId, callback] of queuedFrames) {
          queuedFrames.delete(requestId)
          callback(performance.now())
        }
      }
      events.progress(message)
    }).close)
  } finally {
    window.requestAnimationFrame = originalRequest
    window.cancelAnimationFrame = originalCancel
  }

  requireEqual(integrated.device, reference.device, 'worker adapter')
  if (map || mapFrames < 2 || mapFrames >= progressMessages) throw new Error('Did not verify coalesced map publication after startup')
  const integratedFrames = [...integrated.snapshots, integrated.month]
  for (const [index, expected] of [...reference.snapshots, reference.month].entries()) {
    const actual = integratedFrames[index]
    const label = index < reference.snapshots.length ? `raw step ${expected.step}` : 'monthly mean'
    requireEqual(actual.step, expected.step, `${label} step`)
    compareDate(actual.date, expected.date, label)
    compareValues(actual.values, expected.values, label)
    compareValues(field(actual, 'landFraction'), boundary.landFraction, `${label} land mask`)
  }
  requireEqual(integrated.device, reference.device, 'worker adapter')
  for (const [index, snapshot] of integrated.snapshots.entries()) {
    requireEqual(snapshot.ocean.length, 2 * grid.points, `slab fields at ${snapshot.step}`)
    compareValues(snapshot.ocean, reference.snapshots[index].ocean, `slab fields at ${snapshot.step}`)
  }
  const { stepper, calendar } = SETUP.constants({ ...setup, kits: 0, meanOrography: 0 })
  const { surface, radiation } = stepper
  const analytics = diagnoseEpsMonth({ grid, boundary, field, integrated, dsigma: SETUP.dynamics(setup).dsigma,
    gravity: ga, dryCp: acpd, oceanHeatCapacity: surface.ice.CRHOS * surface.ocean.CPS,
    seconds: (options.end - options.start) * mpstep * 60, includeFields })
  const solarZenith = integrated.snapshots.map(snapshot => diagnoseSolarZenith({ grid,
    step: snapshot.step, values: field(snapshot, 'solarZenithCosine'),
    radiationStep: STEPPER.values({ step: snapshot.step, carbonStep: 0, calendar }).fields.radiation_step,
    dawnDeg: radiation.dawnDeg, fixed: calendar.fixedSun !== null }))
  return { adapter: JSON.parse(integrated.device), points: grid.points, valuesPerFrame, rawSteps: options.checkpoints, solarZenith, ...analytics,
    month: { year: 2, month: 1, firstStep: options.start, lastStep: options.end - 1, samples: options.end - options.start },
    progressMessages, mapFrames, exactMatch: true }
}
