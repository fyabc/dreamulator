import type { StockMapClimateCommand, StockMapClimateReply } from '../eps/stockMapClimate.worker'
import type { EpsMapInput } from '../eps/mapSurface'
import { createEpsLiveClimate } from './epsLiveClimate'
import type { EpsPreviewEvents, EpsPreviewStatus } from './epsPreview'

/** Advance the independent Worker on demand so only one model frame can be in flight. */
export function startOurEpsPreview(input: EpsMapInput, events: EpsPreviewEvents & {
  surface: (landCells: number, peakM: number) => void
}) {
  let worker: Worker | undefined
  let live: ReturnType<typeof createEpsLiveClimate> | undefined
  let status: EpsPreviewStatus = 'loading'
  let awaitingStep = false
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

  function send(command: StockMapClimateCommand, timeoutMs: number) {
    clearTimeout(timeout)
    timeout = setTimeout(() => fail(new Error('Timed out waiting for the OurWebEPS Worker.')), timeoutMs)
    worker?.postMessage(command)
  }

  function requestStep() {
    if (!worker || awaitingStep || animation !== undefined) return
    animation = requestAnimationFrame(() => {
      animation = undefined
      awaitingStep = true
      send({ type: 'advance' }, status === 'loading' ? 120_000 : 30_000)
    })
  }

  setStatus('loading')
  try {
    if (!navigator.gpu) throw new Error('WebGPU is unavailable in this browser or origin.')
    worker = new Worker(new URL('../eps/stockMapClimate.worker.ts', import.meta.url), { type: 'module' })
    worker.onerror = event => fail(event.message || 'OurWebEPS Worker failed to load.')
    worker.onmessageerror = () => fail('Could not decode an OurWebEPS Worker message.')
    worker.onmessage = ({ data }: MessageEvent<StockMapClimateReply>) => {
      if (!worker) return
      clearTimeout(timeout)
      try {
        if (data.type === 'error') return fail(data.message)
        if (data.type === 'ready') {
          live = createEpsLiveClimate(data.run)
          events.device(data.device)
          events.surface(data.landCells, data.peakM)
        } else {
          awaitingStep = false
          if (!live?.accept(data.frame) || !live.latest) throw new Error('Unexpected OurWebEPS frame.')
          events.step(live.latest.step)
          events.frame({ live, frame: live.latest })
          if (status === 'loading') setStatus('running')
        }
        if (status === 'pausing') setStatus('paused')
        if (status === 'loading' || status === 'running') requestStep()
      } catch (error) {
        fail(error)
      }
    }
    send({ type: 'start', runId: crypto.randomUUID(), input }, 120_000)
  } catch (error) {
    fail(error)
  }

  return {
    pause() {
      if (!worker || status !== 'running') return
      cancelAnimation()
      setStatus(awaitingStep ? 'pausing' : 'paused')
    },
    resume() {
      if (!worker || status !== 'paused') return
      setStatus('running')
      requestStep()
    },
    stop() {
      close()
      setStatus('stopped')
    },
    close,
  }
}
