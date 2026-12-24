import { shadeTile, type ShadeInput, type ShadedTile } from './exploreShade'

// One child worker per tile worker. A 256² tile carries about 2.4 MiB of
// samples. At most 12 transfers (~29 MiB) can be awaiting a reply, even if
// the tile worker is busy serving a burst of terrain requests.
const MAX_PENDING = 12
const pending: Array<(result: ShadedTile | null) => void> = []
let worker: Worker | null | undefined

function startWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null
  try {
    const child = new Worker(new URL('./exploreShade.worker.ts', import.meta.url), { type: 'module' })
    child.onmessage = ({ data }: MessageEvent<ShadedTile>) => pending.shift()?.(data)
    const disable = (event: Event) => {
      event.preventDefault()
      worker = null
      child.terminate()
      // Transferred samples cannot be read again. Let the owner resample
      // those tiles locally without losing any outstanding Cesium requests.
      for (const resolve of pending.splice(0)) resolve(null)
    }
    child.onerror = disable
    child.onmessageerror = disable
    return child
  } catch {
    return null
  }
}

export function shadeImagery(input: ShadeInput): Promise<ShadedTile | null> | ShadedTile {
  if (worker === undefined) worker = startWorker()
  const child = worker
  if (!child || pending.length >= MAX_PENDING) return shadeTile(input)
  const buffers = Object.values(input).filter(ArrayBuffer.isView).map(view => view.buffer)
  return new Promise(resolve => {
    child.postMessage(input, buffers)
    pending.push(resolve)
  })
}
