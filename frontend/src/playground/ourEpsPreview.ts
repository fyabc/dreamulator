import type { StockMapClimateCommand, StockMapClimateReply } from '../eps/stockMapClimate.worker'
import type { EpsMapForcing } from '../eps/mapForcing'
import type { EpsMapInput } from '../eps/mapSurface'
import type { StockSpectralResolution } from '../eps/stockSpectralGrid'
import { createEpsLiveClimate, type EpsLiveRun } from './epsLiveClimate'
import type { EpsPreviewEvents, EpsPreviewMonth, EpsPreviewStatus } from './epsPreview'

/** Control the independent integrator and draw only the newest published snapshot. */
export function startOurEpsPreview(input: EpsMapInput, resolution: StockSpectralResolution, events: EpsPreviewEvents & {
  grid: (grid: EpsLiveRun['grid']) => void
  surface: (landCells: number, peakM: number) => void
  forcing: (values: EpsMapForcing) => void
  month: (month: EpsPreviewMonth) => void
}) {
  let worker: Worker | undefined
  let live: ReturnType<typeof createEpsLiveClimate> | undefined
  let status: EpsPreviewStatus = 'loading'
  let animation: number | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined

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
          events.forcing(data.forcing)
          events.grid(data.run.grid)
        } else if (data.type === 'paused') {
          clearTimeout(timeout)
          cancelAnimation()
          publishLatestFrame()
          setStatus('paused')
          return
        } else if (data.type === 'month') {
          if (live?.acceptMonth(data.frame)) events.month({ live, frame: data.frame })
        } else if (live?.accept(data.frame) && live.latest) {
          events.step(live.latest.step)
          drawLatestFrame()
          if (status === 'loading') setStatus('running')
        }
        monitor(30_000)
      } catch (error) {
        fail(error)
      }
    }
    send({ type: 'start', runId: crypto.randomUUID(), input, resolution }, 120_000)
  } catch (error) {
    fail(error)
  }

  return {
    pause() {
      if (!worker || status !== 'running') return
      setStatus('pausing')
      send({ type: 'pause' }, 30_000)
    },
    resume() {
      if (!worker || status !== 'paused') return
      setStatus('running')
      send({ type: 'resume' }, 30_000)
    },
    stop() {
      close()
      setStatus('stopped')
    },
    close,
  }
}
