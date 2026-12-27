import type { SkyEphemerisResult, SkyProgress, SkyQuery } from './types'

export interface BrowserSkyRequest {
  runtime: string
  solver: string
  catalog: string
  /** In-memory catalog text for browser-built worlds (bypasses URL fetch). */
  catalogText?: string
  query: SkyQuery
}

export type BrowserSkyReply = { result: SkyEphemerisResult } | { error: string }

function progress(update: SkyProgress) {
  self.postMessage(update)
}

async function initialize(runtime: string, solver: string) {
  progress({ phase: 'runtime' })
  const { loadPyodide } = await import(/* @vite-ignore */ `${runtime}pyodide.mjs`) as typeof import('pyodide')
  const [python, source] = await Promise.all([loadPyodide({ indexURL: runtime }), fetch(solver)])
  if (!source.ok) throw new Error(`HTTP ${source.status}: ${solver}`)
  progress({ phase: 'packages' })
  await python.loadPackage(['pydantic'])
  progress({ phase: 'solver' })
  python.unpackArchive(new Uint8Array(await source.arrayBuffer()), 'zip', { extractDir: '/solver' })
  python.runPython(`
import json, sys
sys.path.insert(0, '/solver')
from dreamulator.engine.ephemeris import sky_ephemeris
from dreamulator.models.catalog import load_entities

def set_catalog(catalog_json):
    global entities, default_observer
    catalog = json.loads(catalog_json)
    entities = load_entities(catalog)
    default_observer = catalog.get('target_body_id')

def observe_sky(query_json):
    query = json.loads(query_json)
    observer = query.get('from') or default_observer
    if not observer:
        raise ValueError('No observer given and the catalog has no target_body_id')
    return sky_ephemeris(
        entities, observer, query.get('lat', 0), query.get('lon', 0),
        query.get('at', 0), targets=query.get('targets') or None,
        include_events=query.get('includeEvents', True),
    ).model_dump_json()
`)
  return python
}

let runtime: ReturnType<typeof initialize> | undefined
let currentCatalog: string | undefined
let currentCatalogText: string | undefined

self.onmessage = async ({ data }: MessageEvent<BrowserSkyRequest>) => {
  let reply: BrowserSkyReply
  try {
    runtime ??= initialize(data.runtime, data.solver).catch(error => {
      runtime = undefined
      throw error
    })
    const python = await runtime
    progress({ phase: 'positions' })
    const catalogChanged = currentCatalog !== data.catalog ||
      (data.catalogText !== undefined && currentCatalogText !== data.catalogText)
    if (catalogChanged) {
      let text = data.catalogText
      if (text === undefined) {
        const response = await fetch(data.catalog)
        if (!response.ok) throw new Error(`HTTP ${response.status}: ${data.catalog}`)
        text = await response.text()
      }
      python.globals.set('catalog_json', text)
      python.runPython('set_catalog(catalog_json)')
      currentCatalog = data.catalog
      currentCatalogText = data.catalogText
    }
    const observe = (query: SkyQuery) => {
      python.globals.set('query_json', JSON.stringify(query))
      return JSON.parse(python.runPython('observe_sky(query_json)') as string) as SkyEphemerisResult
    }
    // The same solver can place bodies before it searches for rise/set times.
    // Don't add a second pass to slider ticks or subsequent time changes.
    if (catalogChanged && data.query.includeEvents !== false) {
      progress({ phase: 'events', preview: observe({ ...data.query, includeEvents: false }) })
    }
    reply = { result: observe(data.query) }
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : String(error)
    const detail = message.split('\n').find(line => /^[\w.]+(?:Error|Exception):/.test(line))
    reply = { error: detail ?? message }
  }
  self.postMessage(reply)
}
