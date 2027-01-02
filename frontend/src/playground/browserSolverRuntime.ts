import type { PyodideInterface } from 'pyodide'

export async function loadBrowserSolver(runtime: string, solver: string) {
  const { loadPyodide } = await import(/* @vite-ignore */ `${runtime}pyodide.mjs`) as typeof import('pyodide')
  const py = await loadPyodide({ indexURL: runtime })
  await py.loadPackage(__EBM_PACKAGES__)
  const response = await fetch(solver, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`${response.status} ${solver}`)
  py.FS.mkdir('/solver')
  py.unpackArchive(new Uint8Array(await response.arrayBuffer()), 'zip', { extractDir: '/solver' })
  return py
}

export async function installBrowserGridSolver(py: PyodideInterface, progress: (stage: string) => void) {
  const { solveFastClimateGrid } = await import('../climate-core/fastClimateExchange')
  const { resolveFastClimateRoute } = await import('../climate-core/fastClimateRoute')
  py.globals.set('resolve_fast_climate_route', (input: string) => JSON.stringify(resolveFastClimateRoute(JSON.parse(input))))
  py.globals.set('solve_fast_climate_grid', (forcing: string) => {
    const surface = new Uint8Array(py.FS.readFile('/surface.f64'))
    const { packed, metadata } = solveFastClimateGrid(JSON.parse(forcing),
      new Float64Array(surface.buffer), progress)
    py.FS.writeFile('/climate.f32', new Uint8Array(packed.buffer))
    return JSON.stringify(metadata)
  })
  py.runPython(`
import json, sys
from pathlib import Path
sys.path.insert(0, '/solver')
from dreamulator.climate_support import install_fast_climate_router
install_fast_climate_router(resolve_fast_climate_route)

def solve_grid(surface, forcing):
    import numpy as np
    surface.astype('<f8', copy=False).tofile('/surface.f64')
    metadata = json.loads(solve_fast_climate_grid(json.dumps(forcing, allow_nan=False)))
    return np.fromfile('/climate.f32', dtype='<f4'), metadata
`)
}

export async function mount(py: PyodideInterface, root: string, files: Map<string, Blob>) {
  for (const [path, blob] of files) {
    if (path.split('/').some(part => !part || part === '..' || part === '.' || part.includes('\\'))) {
      throw new Error('Invalid project path')
    }
    const target = `${root}/${path}`
    py.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')))
    py.FS.writeFile(target, new Uint8Array(await blob.arrayBuffer()))
  }
}
