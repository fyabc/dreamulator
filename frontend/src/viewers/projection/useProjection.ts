import { useEffect, useRef, useState } from 'react'
import { downloadBlob } from '../../utils/downloadBlob'
import type { ProjectionInput, Output, Reply, Request, View } from './types'

type Size = { width: number; height: number }
type Failure = Extract<Reply, { task: 'error' }>['message']
export const initialView: View = { kind: 'equalEarth', lon: 0, lat: 0, grid: true }
export const limitedProjectionDevice = (Number((navigator as Navigator & { deviceMemory?: number }).deviceMemory) || 8) <= 4 ||
  matchMedia('(pointer: coarse) and (max-width: 1024px)').matches

export function useProjection(input: ProjectionInput | undefined, basename: string) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const worker = useRef<Worker | null>(null)
  const [revision, reload] = useState(0)
  const [view, setView] = useState(initialView)
  const [width, setWidth] = useState(2048)
  const [loaded, setLoaded] = useState<{ input: ProjectionInput; size: Size } | null>(null)
  const source = loaded && loaded.input === input ? loaded.size : null
  const [preview, setPreview] = useState<View | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [complete, setComplete] = useState(false)
  const serial = useRef(0)
  const pending = useRef<Extract<Request, { task: 'render' }> | null>(null)
  const running = useRef(false)
  const filename = useRef('')

  useEffect(() => {
    setLoaded(null)
    setPreview(null)
    setError(null)
    setProgress(null)
    setComplete(false)
    if (canvas.current) canvas.current.width = 0
    if (input === undefined) return
    const instance = new Worker(new URL('./project.worker.ts', import.meta.url), { type: 'module' })
    worker.current = instance
    running.current = false
    pending.current = null
    const fail = (message: Failure) => {
      setError(message)
      setProgress(null)
      running.current = false
    }
    instance.onerror = () => fail('unsupported')
    instance.onmessage = ({ data }: MessageEvent<Reply>) => {
      switch (data.task) {
        case 'source': setLoaded({ input, size: data }); break
        case 'error': fail(data.message); break
        case 'preview': {
          // Coalesce drag events into one in-flight frame and one latest request.
          const next = pending.current
          if (next && data.id !== next.id) {
            instance.postMessage(next)
          } else {
            running.current = false
          }
          const target = canvas.current
          if (target && next) {
            target.width = data.bitmap.width
            target.height = data.bitmap.height
            target.getContext('2d')!.drawImage(data.bitmap, 0, 0)
            setPreview(data.id === next.id ? next.view : null)
          }
          data.bitmap.close()
          break
        }
        case 'progress': setProgress(data.percent); break
        case 'file':
          downloadBlob(data.blob, filename.current)
          setProgress(null)
          setComplete(true)
      }
    }
    const limited = limitedProjectionDevice
    const size = limited ? 2048 : 4096
    if (input === null || input instanceof File) {
      instance.postMessage({ task: 'load', file: input, limited } satisfies Request)
    } else if (input.kind === 'satellite') {
      void import('../map/cubeSurfaceExport').then(({ exportCubeSurface }) => {
        if (instance !== worker.current) return
        const image = exportCubeSurface(input.cube, size)
        instance.postMessage({ task: 'world', raster: { kind: 'satellite', image }, width: size } satisfies Request,
          [image.data.buffer as ArrayBuffer])
      }).catch(() => { if (instance === worker.current) fail('render') })
    } else {
      instance.postMessage({ task: 'world', raster: input, width: size } satisfies Request)
    }
    return () => {
      instance.terminate()
      worker.current = null
    }
  }, [input, revision])

  useEffect(() => {
    if (!source) return
    setComplete(false)
    setPreview(null)
    const task = { task: 'render', output: 'preview', view, width: 1024, id: ++serial.current } as const
    pending.current = task
    if (!running.current) {
      running.current = true
      worker.current?.postMessage(task)
    }
  }, [source, view])

  function save(output: Exclude<Output, 'preview'>) {
    if (!source || progress != null || preview !== view) return
    setComplete(false)
    setError(null)
    setProgress(0)
    filename.current = [basename, view.kind, output, width].join('-') + '.png'
    worker.current?.postMessage({ task: 'render', output, width, view, id: ++serial.current } satisfies Request)
  }
  return { canvas, view, setView, source, limited: limitedProjectionDevice, width, setWidth, restart: () => reload(n => n + 1), save, error,
    progress, complete, ready: !!source && preview === view }
}
