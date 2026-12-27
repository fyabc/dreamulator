import { readElevationPng } from '../../packs/elevationRaster'
import { mark } from '../../../utils/perf'

interface DecodedElevation {
  data: Float32Array
  width: number
  height: number
}

// A blob can be requested concurrently by multiple views. Share the read-only
// buffer without pinning a world's raster after its source blob is released.
const decoded = new WeakMap<Blob, Promise<DecodedElevation>>()

export function decodePngToFloat32(blob: Blob): Promise<DecodedElevation> {
  const hit = decoded.get(blob)
  if (hit) return hit
  mark('elev-decode-start')
  const request = decodeElevation(blob).catch(error => {
    decoded.delete(blob)
    throw error
  }).finally(() => mark('elev-decode-end'))
  decoded.set(blob, request)
  return request
}

/** Canvas converts grayscale PNGs to 8-bit RGBA. Decode the original codes
 * in the truth worker and transfer the buffer without an RGBA readback. */
async function decodeElevation(blob: Blob): Promise<DecodedElevation> {
  if (typeof Worker === 'undefined') {
    const { values: data, width, height } = await readElevationPng(blob, 0, 1)
    return { data, width, height }
  }
  const worker = new Worker(new URL('../truthBase.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<DecodedElevation>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<DecodedElevation | { error: string }>) =>
        'error' in data ? reject(new Error(data.error)) : resolve(data)
      worker.onerror = event => reject(new Error(event.message))
      worker.postMessage({ blob })
    })
  } finally {
    worker.terminate()
  }
}
