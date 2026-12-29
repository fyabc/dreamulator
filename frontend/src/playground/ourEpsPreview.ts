import type { AutomaticPause, RunPlan } from '../eps/runControl'
import type { StockMapClimateCommand, StockMapClimateReply } from '../eps/stockMapClimate.worker'
import type { EpsMapInput } from '../eps/mapSurface'
import type { StockSpectralResolution } from '../eps/stockSpectralGrid'
import type { StockMapCheckpoint } from '../eps/stockMapCheckpoint'
import type { EpsBalance } from '../eps/stockMapBalance'
import type { GcmInitialization, GcmStart } from '../eps/mapInitialization'
import type { StockMapTimestepMinutes } from '../eps/stockMapCalendar'
import { createEpsLiveClimate, type EpsDisplayTerrain, type EpsKoppenYear, type EpsLiveRun } from './epsLiveClimate'
import type { EpsPreviewEvents, EpsPreviewMean, EpsPreviewStatus } from './epsPreview'
import i18n from '../i18n'

/** Control the independent integrator and draw only the newest published snapshot. */
export function startOurEpsPreview(input: EpsMapInput, resolution: StockSpectralResolution, timestepMinutes: StockMapTimestepMinutes, checkpointScope: string,
  initializationStrategy: GcmStart, runPlan: RunPlan, events: EpsPreviewEvents & {
  paused: (automatic: AutomaticPause | null) => void
  initialization: (value: GcmInitialization) => void
  grid: (grid: EpsLiveRun['grid']) => void
  terrain: (terrain: EpsDisplayTerrain) => void
  koppenYear: (year: EpsKoppenYear) => void
  surface: (landCells: number, peakM: number) => void
  mean: (mean: EpsPreviewMean) => void
  archiveReady: (year: number) => void
  balance: (value: EpsBalance) => void
  checkpointSaved: (value: { step: number; year?: number }) => void
  checkpointWriteError: () => void
}, restart?: StockMapCheckpoint, persistRestart = false) {
  let worker: Worker | undefined
  let live: ReturnType<typeof createEpsLiveClimate> | undefined
  let status: EpsPreviewStatus = 'loading'
  let animation: number | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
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
    worker = new Worker(new URL('../eps/stockMapClimate.worker.ts', import.meta.url), { type: 'module' })
    worker.onerror = event => fail(event.message || 'OurWebEPS Worker failed to load.')
    worker.onmessageerror = () => fail('Could not decode an OurWebEPS Worker message.')
    worker.onmessage = ({ data }: MessageEvent<StockMapClimateReply>) => {
      if (!worker) return
      try {
        if (data.type === 'error') return fail(data.message)
        if (data.type === 'gpuUnavailable') return fail(i18n.t(`playground:epsPreview.gpuUnavailable.${data.reason}`))
        if (data.type === 'ready') {
          live = createEpsLiveClimate(data.run)
          events.device(data.device)
          events.surface(data.landCells, data.peakM)
          events.grid(data.run.grid)
          events.terrain(data.terrain)
          events.initialization(data.initialization)
        } else if (data.type === 'paused') {
          clearTimeout(timeout)
          cancelAnimation()
          publishLatestFrame()
          events.paused(data.automatic ?? null)
          setStatus('paused')
          return
        } else if (data.type === 'checkpointSaved') {
          events.checkpointSaved({ step: data.step, year: data.year })
          return
        } else if (data.type === 'checkpointWriteError') {
          events.checkpointWriteError()
          return
        } else if (data.type === 'archiveReady') {
          events.archiveReady(data.year)
          return
        } else if (data.type === 'koppenYear') {
          events.koppenYear(data.year)
          return
        } else if (data.type === 'balance') {
          events.balance(data.balance)
          return
        } else if (data.type === 'climateArchive') {
          exporting?.resolve(data.archive)
          exporting = undefined
          return
        } else if (data.type === 'mean') {
          if (live?.acceptMean(data.frame)) events.mean({ live, frame: data.frame })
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
    send({ type: 'start', runId: restart?.runId ?? crypto.randomUUID(), input, resolution, timestepMinutes, checkpointScope,
      initializationStrategy, runPlan, restart, persistRestart }, 120_000)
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
    resume(runPlan: RunPlan) {
      if (!worker || status !== 'paused') return
      setStatus('running')
      send({ type: 'resume', runPlan }, 30_000)
    },
    stop() {
      close()
      setStatus('stopped')
    },
    close,
  }
}
