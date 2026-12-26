import { renderClimateRaster, type ClimateRasterJob } from './climateDownscale'

self.onmessage = ({ data }: MessageEvent<ClimateRasterJob>) => {
  const pixels = renderClimateRaster(data)
  self.postMessage(pixels, { transfer: [pixels.buffer] })
}
