import { koppenRasterPixels, type KoppenRasterInput } from './koppenDownscale'
import { uccRasterPixels, type UccRasterInput } from './uccDownscale'

export type ClimateClassWorkerInput = (KoppenRasterInput & { kind: 'koppen' }) | (UccRasterInput & { kind: 'ucc' })

self.onmessage = ({ data }: MessageEvent<ClimateClassWorkerInput>) => {
  const pixels = data.kind === 'ucc' ? uccRasterPixels(data) : koppenRasterPixels(data)
  self.postMessage(pixels, { transfer: pixels ? [pixels.buffer] : [] })
}
