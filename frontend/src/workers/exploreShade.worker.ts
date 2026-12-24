import { shadeTile, type ShadeInput } from './exploreShade'

// Synchronous per tile, so replies follow the input queue in order.
self.onmessage = ({ data }: MessageEvent<ShadeInput>) => {
  const result = shadeTile(data)
  self.postMessage(result, { transfer: [result.rgba.buffer] })
}
