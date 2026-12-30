import source from '../../../src/dreamulator/map/water_snapshot.py?raw'
import geometry from '../../../src/dreamulator/map/cube_geometry.json?raw'
import grid from '../../../src/dreamulator/map/cube_grid.py?raw'
import cube from '../../../src/dreamulator/map/cube_snapshot.py?raw'
import canvas from '../../../src/dreamulator/map/td_canvas.py?raw'

export async function initialize(runtime: string) {
  const moduleUrl = `${runtime}pyodide.mjs`
  const { loadPyodide } = await import(moduleUrl) as typeof import('pyodide')
  const python = await loadPyodide({ indexURL: runtime })
  python.FS.mkdirTree('dreamulator/map')
  python.FS.writeFile('dreamulator/map/cube_geometry.json', geometry)
  python.FS.writeFile('dreamulator/map/cube_grid.py', grid)
  python.FS.writeFile('dreamulator/map/cube_snapshot.py', cube)
  python.FS.writeFile('dreamulator/map/td_canvas.py', canvas)
  python.runPython(source)
  return python
}
