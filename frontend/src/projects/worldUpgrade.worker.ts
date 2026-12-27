import { loadBrowserSolver } from '../playground/browserSolverRuntime'

self.onmessage = async ({ data }) => {
  try {
    const py = await loadBrowserSolver(data.runtime, data.solver)
    for (const [index, files] of [data.inputs, ...data.references].entries()) {
      for (const [key, text] of Object.entries<string>(files)) {
        const path = '/inputs/' + index + '/' + key
        py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
        py.FS.writeFile(path, text)
      }
    }
    self.postMessage(JSON.parse(await py.runPythonAsync(`
import json, sys
from pathlib import Path
sys.path.insert(0, '/solver')
from dreamulator.world_upgrade import inspect_inputs
root = Path('/inputs')
json.dumps([inspect_inputs(root / '0', root / str(i)) for i in range(1, len(list(root.iterdir())))], allow_nan=False)
`)))
  } catch (error) {
    self.postMessage({ error: String(error) })
  }
}
