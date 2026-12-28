import source from '../../../src/dreamulator/map/water_snapshot.py?raw'
import grid from '../../../src/dreamulator/map/cube_grid.py?raw'
import cube from '../../../src/dreamulator/map/cube_snapshot.py?raw'
import canvas from '../../../src/dreamulator/map/td_canvas.py?raw'
import type { TerrainWaterQuery, TerrainWaterSite } from './terrainWater'

export interface SiteRequest {
  runtime: string
  payload: ArrayBuffer
  planet: string
  query: TerrainWaterQuery
}

export type SiteReply = { result: TerrainWaterSite } | { error: string }

async function initialize(runtime: string) {
  const moduleUrl = `${runtime}pyodide.mjs`
  const { loadPyodide } = await import(moduleUrl) as typeof import('pyodide')
  const python = await loadPyodide({ indexURL: runtime })
  python.FS.mkdirTree('dreamulator/map')
  python.FS.writeFile('dreamulator/map/cube_grid.py', grid)
  python.FS.writeFile('dreamulator/map/cube_snapshot.py', cube)
  python.FS.writeFile('dreamulator/map/td_canvas.py', canvas)
  python.runPython(source)
  return python
}

let ready: ReturnType<typeof initialize> | undefined

self.onmessage = async ({ data }: MessageEvent<SiteRequest>) => {
  let reply: SiteReply
  try {
    ready ??= initialize(data.runtime).catch(error => {
      ready = undefined
      throw error
    })
    const python = await ready
    python.FS.writeFile('/water.json', new Uint8Array(data.payload))
    try {
      if (python.runPython(`with open('/water.json', encoding='utf-8') as window_file:
    cube_window = json.load(window_file).get('schema') == CUBE_SCHEMA
cube_window`)) await python.loadPackage('numpy')
      python.globals.set('planet_id', data.planet)
      python.globals.set('query_json', JSON.stringify(data.query))
      const result = python.runPython(`
from pathlib import Path
query = json.loads(query_json)
json.dumps(query_published_site(Path('/water.json').read_bytes(), planet_id,
    query.pop('revision'), query.pop('parent'), query), allow_nan=False)
`)
      reply = { result: JSON.parse(result) }
    } finally {
      python.FS.unlink('/water.json')
    }
  } catch (error) {
    reply = { error: String(error) }
  }
  self.postMessage(reply)
}
