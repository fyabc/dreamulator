import { createEpsLiveClimate, type EpsLiveFrame, type EpsModelDate, type EpsMonthlyFrame } from './epsLiveClimate'

export const epsPreviewEnabled = import.meta.env.DEV && import.meta.env.VITE_EPS_LIVE_PREVIEW === '1'
export type EpsPreviewStatus = 'loading' | 'running' | 'pausing' | 'paused' | 'stopped' | 'failed'
type LiveClimate = ReturnType<typeof createEpsLiveClimate>
export type EpsPreviewFrame = { live: LiveClimate; frame: NonNullable<LiveClimate['latest']> }
export type EpsPreviewMonth = { live: LiveClimate; frame: EpsMonthlyFrame }
export type EpsMapFrame = EpsPreviewFrame | EpsPreviewMonth

type CandidateGrid = { points: number; longitudes: number; latitudesDeg: ArrayLike<number> }
type CandidateFrame = { step: number; date: EpsModelDate; values: Float32Array; layers: number }
type CandidateField = 'airTemperature' | 'windU' | 'windV'
type CandidateProgress = { type: 'progress'; latest: CandidateFrame;
  averages: { months: { year: number; month: number; snapshot: CandidateFrame }[] } | null }
type CandidateMessage = { type: 'loaded'; device: string } | CandidateProgress
  | { type: 'checkpoint' } | { type: 'error'; message: string }

const relativeStepOrigin = 11_520

export interface EpsPreviewEvents {
  status: (status: EpsPreviewStatus) => void
  frame: (data: EpsPreviewFrame) => void
  step: (step: number) => void
  error: (message: string) => void
  device: (name: string) => void
}

export function startEpsPreview(events: EpsPreviewEvents, observeEveryStep?: (message: CandidateProgress) => void) {
  const abort = new AbortController()
  let worker: Worker | undefined
  let status: EpsPreviewStatus = 'loading'
  let pending: EpsLiveFrame | undefined
  let live: LiveClimate | undefined
  let frameRequest: number | undefined
  let phaseTimer: ReturnType<typeof setTimeout> | undefined

  function setStatus(next: EpsPreviewStatus) {
    status = next
    events.status(next)
  }

  function close() {
    abort.abort()
    if (frameRequest !== undefined) cancelAnimationFrame(frameRequest)
    clearTimeout(phaseTimer)
    worker?.terminate()
  }

  function fail(error: unknown) {
    if (abort.signal.aborted) return
    close()
    events.error(error instanceof Error ? error.message : String(error))
    setStatus('failed')
  }

  function publish() {
    if (frameRequest !== undefined) cancelAnimationFrame(frameRequest)
    frameRequest = undefined
    if (!live || !pending || abort.signal.aborted) return
    try {
      if (live.accept(pending) && live.latest) events.frame({ live, frame: live.latest })
    } catch (error) {
      fail(error)
    }
    pending = undefined
  }

  async function open() {
    if (!epsPreviewEnabled || !('gpu' in navigator)) throw new Error('WebGPU is unavailable in this browser or origin.')
    const base = `${import.meta.env.BASE_URL}_eps-candidate/`
    const source = `${base}src/model/climate/gcm`
    const load = (entry: string) => import(/* @vite-ignore */ `${source}/${entry}`)
    const fixture = fetch(`${base}fixture.json`, { signal: abort.signal }).then(response => {
      if (!response.ok) throw new Error(`EPS fixture: HTTP ${response.status}`)
      return response.json() as Promise<{ version: string; namelists: Record<string, string>; surfaceFiles?: Record<string, string> }>
    })
    const [{ GCM }, { GCM_GRID }, { GCM_BOUNDARY }, { GCM_FIELDS }, { version, namelists, surfaceFiles }] = await Promise.all([
      load('index.ts'), load('grid/index.ts'), load('boundary/index.ts'), load('fields/index.ts'), fixture,
    ])
    if (abort.signal.aborted) return
    const grid: CandidateGrid = GCM_GRID.forLatitudes(32)
    const boundary = surfaceFiles ?? GCM_BOUNDARY.files({ grid, landFraction: new Float64Array(grid.points), geopotential: new Float64Array(grid.points) })
    const runId = crypto.randomUUID()
    live = createEpsLiveClimate({ format: 1, runId, solver: 'eps', solverVersion: version, secondsPerStep: 2700,
      grid: { latitudeCentersDeg: Float64Array.from(grid.latitudesDeg), longitudeCount: grid.longitudes, firstLongitudeDeg: 0 } })
    worker = new Worker(`${source}/runner/webgpu/gcm.worker.ts?worker_file&type=module`, { type: 'module' })
    worker.onerror = event => fail(event.message || 'EPS Worker failed to load.')
    worker.onmessageerror = () => fail('Could not decode an EPS Worker message.')
    worker.onmessage = ({ data }: MessageEvent<CandidateMessage>) => {
      if (abort.signal.aborted) return
      try {
        if (data.type === 'error') return fail(data.message)
        if (data.type === 'loaded') {
          events.device(data.device)
          worker?.postMessage({ type: 'resume' })
          return
        }
        if (data.type === 'checkpoint' && status === 'pausing') {
          clearTimeout(phaseTimer)
          publish()
          if (!abort.signal.aborted) setStatus('paused')
          return
        }
        if (data.type !== 'progress') return
        const snapshot = data.latest
        if (snapshot.layers !== 10 || snapshot.values.length !== GCM_FIELDS.fieldCount(10) * grid.points) {
          throw new Error('Unexpected EPS snapshot layout.')
        }
        const field = (name: CandidateField): Float32Array => GCM_FIELDS.field({ snapshot, field: name })
        const step = snapshot.step - relativeStepOrigin
        pending = { kind: 'instantaneous', runId, step, modelDate: snapshot.date,
          airTemperature2mK: field('airTemperature'), lowestLayerWindEastMs: field('windU'), lowestLayerWindNorthMs: field('windV') }
        events.step(step)
        if (status === 'loading') {
          clearTimeout(phaseTimer)
          publish()
          if (!abort.signal.aborted) setStatus('running')
        } else if (frameRequest === undefined) frameRequest = requestAnimationFrame(publish)
        observeEveryStep?.(data)
      } catch (error) {
        fail(error)
      }
    }
    worker.postMessage({ type: 'start', truncation: 21, layers: 10, files: { ...namelists, ...boundary },
      config: GCM.DEFAULT_CONFIG, previousConfig: null, restart: null, averager: null,
      publishEvery: observeEveryStep ? 1 : 4, startPaused: true, restoreCo2: false })
  }

  setStatus('loading')
  phaseTimer = setTimeout(() => fail('Timed out waiting for the first EPS frame.'), 120_000)
  void open().catch(fail)

  return {
    pause() {
      if (status !== 'running' || abort.signal.aborted) return
      setStatus('pausing')
      worker?.postMessage({ type: 'pause' })
      worker?.postMessage({ type: 'checkpoint' })
      phaseTimer = setTimeout(() => fail('Timed out waiting for the EPS Worker to pause.'), 30_000)
    },
    resume() {
      if (status !== 'paused' || abort.signal.aborted) return
      setStatus('running')
      worker?.postMessage({ type: 'resume' })
    },
    stop() {
      close()
      setStatus('stopped')
    },
    close,
  }
}
