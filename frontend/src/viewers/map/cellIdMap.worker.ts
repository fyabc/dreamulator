import { fillCellIdMap, type CellArrays } from './cellIdRaster'

type Request = CellArrays & { width: number; height: number }

self.onmessage = ({ data }: MessageEvent<Request>) => {
  const map = fillCellIdMap(data, data.width, data.height)
  self.postMessage({ map }, { transfer: [map.buffer] })
}
