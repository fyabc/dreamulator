import { nightPattern, type NightSource } from './nightPattern'

self.onmessage = ({ data }: MessageEvent<NightSource>) => {
  const points = nightPattern(data)
  self.postMessage(points, { transfer: [points.buffer] })
}
