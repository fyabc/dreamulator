import { loadBrowserSolver, mount } from '../playground/browserSolverRuntime'
import type { MapMetadata } from '../viewers/map/types'

export type Cube = NonNullable<MapMetadata['cube_terrain']>
export type TerrainRequest = {
  runtime: string; solver: string; files: Map<string, Blob>
  task: 'cube' | 'truth' | 'conditioning'; planet: string; meta: MapMetadata
}
export type TerrainReply = { cube: Cube; packets: Map<number, Blob> } | { truth: Blob }
  | { packet: Blob; native: Blob | null } | { error: string }

let solver: ReturnType<typeof loadBrowserSolver> | undefined

async function prepare(request: TerrainRequest): Promise<TerrainReply> {
  const { runtime, solver: url, files, planet, task, meta } = request
  const py = await (solver ??= loadBrowserSolver(runtime, url))
  const root = '/terrain-input'
  const read = (name: string, type = 'application/octet-stream') =>
    new Blob([new Uint8Array(py.FS.readFile(root + '/' + name))], { type })
  try {
    await mount(py, root, files)
    py.globals.set('request', JSON.stringify([root, planet, JSON.stringify(meta), task]))
    const result = py.runPython(`
import json, sys
from pathlib import Path
if '/solver' not in sys.path:
    sys.path.insert(0, '/solver')
from dreamulator.browser_terrain import prepare_terrain
root, planet, metadata, task = json.loads(request)
prepare_terrain(Path(root), planet, metadata, task)
`)
    if (task === 'cube') {
      const cube: Cube = JSON.parse(result)
      const packets = new Map<number, Blob>()
      for (const size of new Set([cube.preview, cube.size])) packets.set(size, read(size + '.bin'))
      return { cube, packets }
    }
    if (task === 'truth') return { truth: read('maps/' + planet + '/terrain/truth.png', 'image/png') }
    return { packet: read('td.msgpack'), native: py.FS.analyzePath(root + '/native.bin.gz').exists ? read('native.bin.gz') : null }
  } finally {
    py.runPython("import shutil; shutil.rmtree('/terrain-input', ignore_errors=True)")
  }
}

self.onmessage = async ({ data }: MessageEvent<TerrainRequest>) => {
  try {
    self.postMessage(await prepare(data))
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
