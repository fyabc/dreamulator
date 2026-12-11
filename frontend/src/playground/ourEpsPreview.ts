import type { StockMapClimateCommand, StockMapClimateReply } from '../eps/stockMapClimate.worker'
import type { EpsMapInput } from '../eps/mapSurface'
import type { StockSpectralResolution } from '../eps/stockSpectralGrid'
import type { StockMapCheckpoint } from '../eps/stockMapCheckpoint'
import type { EpsBalance } from '../eps/stockMapBalance'
import { createEpsLiveClimate, type EpsLiveRun } from './epsLiveClimate'
import type { EpsPreviewEvents, EpsPreviewMonth, EpsPreviewStatus } from './epsPreview'

/** Control the independent integrator and draw only the newest published snapshot. */
export function startOurEpsPreview(input: EpsMapInput, resolution: StockSpectralResolution, events: EpsPreviewEvents & {
  grid: (grid: EpsLiveRun['grid']) => void
  surface: (landCells: number, peakM: number) => void
  month: (month: EpsPreviewMonth) => void
  archiveReady: (year: number) => void
  balance: (value: EpsBalance) => void
}, restart?: StockMapCheckpoint) {
  let worker: Worker | undefined
  let live: ReturnType<typeof createEpsLiveClimate> | undefined
  let status: EpsPreviewStatus = 'loading'
  let animation: number | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  let saving: { resolve: (value: StockMapCheckpoint) => void; reject: (error: Error) => void } | undefined
  let exporting: { resolve: (value: Blob | null) => void; reject: (error: Error) => void } | undefined

  function setStatus(next: EpsPreviewStatus) {
    status = next
    events.status(next)
  }

  function cancelAnimation() {
    if (animation !== undefined) cancelAnimationFrame(animation)
    animation = undefined
  }

  function close() {
    cancelAnimation()
    clearTimeout(timeout)
    worker?.terminate()
    worker = undefined
    saving?.reject(new Error('The EPS checkpoint request ended before completion.'))
    saving = undefined
    exporting?.reject(new Error('The EPS climate export ended before completion.'))
    exporting = undefined
  }

  function fail(error: unknown) {
    close()
    events.error(error instanceof Error ? error.message : String(error))
    setStatus('failed')
  }

  /** Keep an independent watchdog while the Worker is initializing or running. */
  function monitor(timeoutMs: number) {
    clearTimeout(timeout)
    timeout = setTimeout(() => fail(new Error('Timed out waiting for the OurWebEPS Worker.')), timeoutMs)
  }

  function send(command: StockMapClimateCommand, timeoutMs: number) {
    monitor(timeoutMs)
    worker?.postMessage(command)
  }

  /** Publish a single current frame to the map, including the final frame on pause. */
  function publishLatestFrame() {
    animation = undefined
    if (live?.latest) events.frame({ live, frame: live.latest })
  }

  function drawLatestFrame() {
    if (animation !== undefined) return
    animation = requestAnimationFrame(publishLatestFrame)
  }

  setStatus('loading')
  try {
    if (!navigator.gpu) throw new Error('WebGPU is unavailable in this browser or origin.')
    worker = new Worker(new URL('../eps/stockMapClimate.worker.ts', import.meta.url), { type: 'module' })
    worker.onerror = event => fail(event.message || 'OurWebEPS Worker failed to load.')
    worker.onmessageerror = () => fail('Could not decode an OurWebEPS Worker message.')
    worker.onmessage = ({ data }: MessageEvent<StockMapClimateReply>) => {
      if (!worker) return
      try {
        if (data.type === 'error') return fail(data.message)
        if (data.type === 'ready') {
          live = createEpsLiveClimate(data.run)
          events.device(data.device)
          events.surface(data.landCells, data.peakM)
          events.grid(data.run.grid)
        } else if (data.type === 'paused') {
          clearTimeout(timeout)
          cancelAnimation()
          publishLatestFrame()
          setStatus('paused')
          if (saving) send({ type: 'checkpoint' }, 30_000)
          return
        } else if (data.type === 'checkpoint') {
          clearTimeout(timeout)
          saving?.resolve(data.value)
          saving = undefined
          return
        } else if (data.type === 'archiveReady') {
          events.archiveReady(data.year)
          return
        } else if (data.type === 'balance') {
          events.balance(data.balance)
          return
        } else if (data.type === 'climateArchive') {
          exporting?.resolve(data.archive)
          exporting = undefined
          return
        } else if (data.type === 'month') {
          if (live?.acceptMonth(data.frame)) events.month({ live, frame: data.frame })
        } else if (live?.accept(data.frame) && live.latest) {
          events.step(live.latest.step)
          drawLatestFrame()
          if (status === 'loading' && !restart) setStatus('running')
        }
        monitor(30_000)
      } catch (error) {
        fail(error)
      }
    }
    send({ type: 'start', runId: restart?.runId ?? crypto.randomUUID(), input, resolution, restart }, 120_000)
  } catch (error) {
    fail(error)
  }

  return {
    /** Export closed statistics without pausing the integration. */
    exportClimate(year: number) {
      return new Promise<Blob | null>((resolve, reject) => {
        if (!worker || exporting) return reject(new Error('EPS climate export is unavailable'))
        exporting = { resolve, reject }
        worker.postMessage({ type: 'exportClimate', year } satisfies StockMapClimateCommand)
      })
    },
    pause() {
      if (!worker || status !== 'running') return
      setStatus('pausing')
      send({ type: 'pause' }, 30_000)
    },
    resume() {
      if (!worker || status !== 'paused' || saving) return
      setStatus('running')
      send({ type: 'resume' }, 30_000)
    },
    /** Stop at a completed batch before reading the persisted solver state. */
    checkpoint() {
      return new Promise<StockMapCheckpoint>((resolve, reject) => {
        if (!worker || saving || (status !== 'running' && status !== 'paused')) {
          reject(new Error('The EPS run cannot be saved at this time.'))
          return
        }
        saving = { resolve, reject }
        if (status === 'running') {
          setStatus('pausing')
          send({ type: 'pause' }, 30_000)
        } else send({ type: 'checkpoint' }, 30_000)
      })
    },
    stop() {
      close()
      setStatus('stopped')
    },
    close,
  }
}
