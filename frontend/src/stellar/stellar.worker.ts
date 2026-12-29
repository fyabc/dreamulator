import physics from '../../../src/dreamulator/engine/stellar_physics.py?raw'
import preview from '../../../src/dreamulator/engine/stellar_preview.py?raw'
import structure from '../../../src/dreamulator/engine/system_structure.py?raw'
import orbit from '../../../src/dreamulator/engine/orbit_preview.py?raw'
import tidal from '../../../src/dreamulator/engine/tidal_physics.py?raw'
import dynamics from '../../../src/dreamulator/engine/satellite_dynamics.py?raw'
import type { StellarSettings } from './model'

async function initialize(runtime: string) {
  const { loadPyodide } = await import(/* @vite-ignore */ runtime + 'pyodide.mjs') as typeof import('pyodide')
  const py = await loadPyodide({ indexURL: runtime })
  py.FS.mkdir('stellar_core')
  py.FS.writeFile('stellar_core/__init__.py', '')
  py.FS.writeFile('stellar_core/stellar_physics.py', physics)
  py.FS.writeFile('stellar_core/stellar_preview.py', preview)
  py.FS.writeFile('stellar_core/orbit_preview.py', orbit)
  py.FS.writeFile('stellar_core/satellite_dynamics.py', dynamics)
  py.FS.writeFile('stellar_core/tidal_physics.py', tidal)
  py.FS.writeFile('stellar_core/system_structure.py', structure)
  py.runPython('from stellar_core.system_structure import propose_body')
  py.runPython('import json\nfrom stellar_core.orbit_preview import preview_system_star, preview_orbit, preview_body')
  return py
}

let core: ReturnType<typeof initialize> | undefined
let scipy: Promise<unknown> | undefined

let latest = 0
self.onmessage = async ({ data }: MessageEvent<{ ticket: number; runtime: string; values: { mass?: number }; system: StellarSettings; structure?: 'add'; physical_id?: string; body_id?: string; star_id?: string }>) => {
  const { ticket, runtime, values, system, body_id, star_id, physical_id } = data
  latest = ticket
  try {
    const py = await (core ??= initialize(runtime))
    if (ticket !== latest) return
    if (star_id ? values.mass == null : system.stars.some(s => s.mass == null)) await (scipy ??= py.loadPackage('scipy'))
    if (ticket !== latest) return
    py.globals.set('payload', JSON.stringify({ system, values, body_id, star_id, physical_id }))
    const run = data.structure ? 'propose_body' : star_id ? 'preview_system_star' : physical_id ? 'preview_body' : 'preview_orbit'
    const result = JSON.parse(py.runPython(`json.dumps(${run}(**json.loads(payload)), allow_nan=False)`))
    self.postMessage({ ticket, result: star_id ? { ...values, ...result } : result })
  } catch (error) {
    const invalid = /ValueError|OverflowError|ZeroDivisionError|TypeError|KeyError/.test(String(error))
    if (!invalid) { console.error(error); core = undefined; scipy = undefined }
    self.postMessage({ ticket, error: invalid ? 'invalid' : 'unavailable' })
  }
}
