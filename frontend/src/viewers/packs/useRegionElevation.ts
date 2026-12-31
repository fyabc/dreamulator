import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ElevationWorkerRequest, ElevationWorkerRequestEnvelope, ElevationWorkerResult,
} from '../../workers/regionElevation.worker'
import type { ElevationFormat, ElevationRaster } from './elevationRaster'
import { downloadBlob } from '../../utils/downloadBlob'

export type ElevationInput = Exclude<ElevationWorkerRequest, { kind: 'export' }>
type Ready = Extract<ElevationWorkerResult, { kind: 'preview' | 'ready' | 'landing' }>

/** The pictures of the request before the current one, for showing while a new selection is sampled. */
export interface PreviousElevation {
  ready: Ready | null
  context: ElevationRaster | null
  input: ElevationInput
}

const blobKeys = new WeakMap<Blob, number>()
let nextBlobKey = 1

/** Identifies a blob across requests without copying it, so the worker can reuse its decoded form. */
export function elevationBlobKey(blob: Blob) {
  let key = blobKeys.get(blob)
  if (key === undefined) {
    key = nextBlobKey++
    blobKeys.set(blob, key)
  }
  return key
}

let nextRequestId = 1

export function useRegionElevation(input: ElevationInput | null) {
  const workerRef = useRef<Worker | null>(null)
  const requestId = useRef<number | undefined>(undefined)
  const filename = useRef<string | null>(null)
  const [ready, setReady] = useState<Ready | null>(null)
  const [context, setContext] = useState<ElevationRaster | null>(null)
  const [failed, setFailed] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [attempt, setAttempt] = useState(0)
  // The last pictures together with the input they belong to; each reply
  // records its own input, so a picture is never attributed to a newer request.
  const latest = useRef<PreviousElevation | null>(null)
  const previous = useRef<PreviousElevation | null>(null)

  // One worker serves this hook for its whole life. It keeps the decoded
  // source of the last request, so sampling the same raster again, as after
  // moving a selection, skips the decode.
  useEffect(() => () => {
    workerRef.current?.terminate()
    workerRef.current = null
  }, [])

  useEffect(() => {
    previous.current = latest.current
    setReady(null)
    setContext(null)
    setFailed(false)
    setExporting(false)
    if (!input) return
    const id = nextRequestId++
    requestId.current = id
    const fail = () => {
      workerRef.current?.terminate()
      workerRef.current = null
      setFailed(true)
      setExporting(false)
    }
    try {
      let worker = workerRef.current
      if (!worker) {
        worker = new Worker(new URL('../../workers/regionElevation.worker.ts', import.meta.url), { type: 'module' })
        workerRef.current = worker
      }
      worker.onerror = fail
      worker.onmessage = ({ data }: MessageEvent<ElevationWorkerResult>) => {
        // A reply to a request that has been replaced belongs to a selection that is no longer shown.
        if (data.requestId !== id) return
        const collect = (change: Partial<PreviousElevation>) => {
          latest.current = { ready: null, context: null, ...latest.current, input, ...change }
        }
        if (data.kind === 'error') fail()
        else if (data.kind === 'file' && filename.current) {
          downloadBlob(data.blob, filename.current)
          setExporting(false)
        } else if (data.kind === 'preview' || data.kind === 'ready' || data.kind === 'landing') {
          collect({ ready: data })
          setReady(data)
        } else if (data.kind === 'context') {
          collect({ context: data.raster })
          setContext(data.raster)
          // A context-only request is finished here, and its decoded raster is large.
          if (input.kind === 'context') {
            worker?.terminate()
            workerRef.current = null
          }
        }
      }
      worker.postMessage({ ...input, requestId: id } satisfies ElevationWorkerRequest & { requestId: number })
    } catch {
      fail()
    }
  }, [input, attempt])

  return {
    // Effects run after the children. A new frame must never sample a worker with the old request.
    ready: latest.current?.input === input ? ready : null, context, failed, exporting, previous: previous.current,
    sampleWindow: useCallback((size: number, tile?: { x: number; y: number; span: number }) => {
      if (!workerRef.current || latest.current?.input !== input || input?.kind !== 'global' ||
          input.cacheKey === undefined || !ready) throw new Error('Region source unavailable')
      const { port1, port2 } = new MessageChannel()
      workerRef.current.postMessage({ kind: 'sample', size, tile, window: input.window, cacheKey: input.cacheKey, port: port1 }, [port1])
      return port2
    }, [input, ready]),
    retry: () => setAttempt((count) => count + 1),
    download: (name: string, size: number | null, format: ElevationFormat, metadata: Record<string, unknown>, raster?: ElevationRaster) => {
      if (!workerRef.current || !ready || exporting) return
      filename.current = `${name}.${format}`
      setFailed(false)
      setExporting(true)
      workerRef.current.postMessage({ kind: 'export', size, format, metadata, raster, requestId: requestId.current } satisfies ElevationWorkerRequestEnvelope)
    },
  }
}
