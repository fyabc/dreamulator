/** Off-main-thread surface composition: truth decode, per-cell rasterization
 *  and the reflectance pass all run here; the main thread only uploads RGBA.
 *  When a previous picture is supplied, an instant remap of changed biome
 *  interiors is posted first so palette edits show immediately. */
import { packRgb, processSurfaceJob, remapReflectance, type SurfaceJob } from './surfaceComposer'

self.onmessage = async ({ data }: MessageEvent<SurfaceJob>) => {
  const scope = self as unknown as Worker
  if (data.prevRgba && data.prevTables) {
    const changes: Array<readonly [number, number]> = []
    for (const name of Object.keys(data.tables.reflectance)) {
      const old = data.prevTables.reflectance[name]
      const next = data.tables.reflectance[name]
      if (old && next && (old[0] !== next[0] || old[1] !== next[1] || old[2] !== next[2])) {
        changes.push([packRgb(old), packRgb(next)])
      }
    }
    if (changes.length) {
      const interim = remapReflectance(data.prevRgba, changes)
      scope.postMessage({ rgba: interim, interim: true }, [interim.buffer])
    }
  }
  const rgba = await processSurfaceJob(data)
  scope.postMessage({ rgba }, [rgba.buffer])
}
