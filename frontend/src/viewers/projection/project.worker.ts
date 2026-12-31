import { createProjection, finishMap, paintRows, type Raster } from './projection'
import { loadSource, worldImage } from './source'
import type { Request, Reply } from './types'

let source: Raster | undefined
let latest = 0
function send(message: Reply, transfers: Transferable[] = []) {
  self.postMessage(message, { transfer: transfers })
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    send({ task: 'error', message: 'unsupported' })
    return
  }
  if (data.task === 'load' || data.task === 'world') {
    try {
      source = data.task === 'load' ? await loadSource(data.file, data.limited)
        : await worldImage(data.raster, data.width)
      send({ task: 'source', width: source.width, height: source.height })
    } catch (error) {
      send({ task: 'error', message: data.task === 'world' ? 'render' : error instanceof RangeError ? 'size' : 'decode' })
    }
    return
  }
  if (!source) return
  const { id, output, view, width } = data
  latest = id
  const preview = output === 'preview'
  try {
    const frame = createProjection(view, width)
    const canvas = new OffscreenCanvas(width, frame.height)
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    if (output !== 'grid') {
      const step = preview ? 128 : 64
      let tick = performance.now()
      for (let y = 0; y < canvas.height; y += step) {
        const strip = ctx.createImageData(width, Math.min(step, canvas.height - y))
        paintRows(frame, source, y, strip)
        ctx.putImageData(strip, 0, y)
        if (!preview && performance.now() - tick > 80) {
          tick = performance.now()
          send({ task: 'progress', percent: Math.round(95 * (y + strip.height) / canvas.height) })
        }
      }
    }
    finishMap(ctx, frame, output === 'grid')
    if (preview) {
      const bitmap = canvas.transferToImageBitmap()
      send({ task: 'preview', bitmap, id, height: frame.height }, [bitmap])
    } else {
      send({ task: 'progress', percent: 96 })
      const blob = await canvas.convertToBlob({ type: 'image/png' })
      if (latest === id) send({ task: 'file', id, blob })
    }
    canvas.width = 0
  } catch {
    send({ task: 'error', message: 'render' })
  }
}
