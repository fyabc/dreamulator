import historyModule from '../../../src/dreamulator/branch_history.py?raw'
import { loadBrowserSolver } from '../playground/browserSolverRuntime'

// Mount only the reviewed inputs. The manager never sees the user's live directory.
self.onmessage = async ({ data }) => {
  try {
    const py = await loadBrowserSolver(data.runtime, data.solver)
    for (const [key, blob] of data.files as Map<string, Blob>) {
      if (key.split('/').some(part => !part || part.includes('\\') || part.includes('\0') || part === '..' || part === '.')) throw new Error('invalid')
      const path = '/worlds/' + data.id + '/' + key
      py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
      py.FS.writeFile(path, new Uint8Array(await blob.arrayBuffer()))
    }
    if (data.history) py.FS.writeFile('/solver/dreamulator/branch_history.py', new TextEncoder().encode(historyModule))
    py.globals.set('change_json', JSON.stringify(data.history ?? null))
    py.globals.set('parameters_json', JSON.stringify(data.parameters))
    py.globals.set('world_id', data.id)
    const result = await py.runPythonAsync(`
import sys, json
from pathlib import Path
sys.path.insert(0, '/solver')
from dreamulator.branch_manager import BranchManager
from dreamulator.resolver import LayerResolver
from dreamulator.world_manager import WorldManager
world_dir = Path('/worlds') / world_id
manager = BranchManager(world_dir)
options = json.loads(parameters_json)
if options:
    manager.create_branch(**options)
issues = WorldManager(world_dir.parent).validate_world(world_id)
rows = []
for branch in manager.list_branches():
    resolver = LayerResolver(world_dir, branch.name)
    scopes = resolver.iter_scope_dirs()
    if not options and change_json == 'null':
        import shutil
        test = Path('/validation') / world_id
        test.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(world_dir / 'world.yaml', test / 'world.yaml')
        for scope in reversed(list(scopes)):
            if (scope / 'layers').is_dir():
                shutil.copytree(scope / 'layers', test / 'layers', dirs_exist_ok=True)
        issues.extend(f'{branch.name}: {msg}' for msg in WorldManager(test.parent).validate_world(world_id))
        shutil.rmtree(test)
    rows.append(branch.model_dump(mode='json'))
out = dict(branches=rows, errors=issues)
change = json.loads(change_json)
if change is not None:
    from dreamulator.branch_history import BranchHistory, HistoryAction
    import os
    # A mount changes MEMFS timestamps. Keep repeat pins of unchanged inputs identical.
    for file in world_dir.rglob('*'):
        if file.is_file():
            os.utime(file, (946684800, 946684800))
    history = BranchHistory(world_dir)
    if change:
        history.apply(HistoryAction.model_validate(change))
        history = BranchHistory(world_dir)
    out['report'] = history.report()
    out['entries'] = [path.name for path in history.root.glob('*')]
json.dumps(out)
`)
    const response = JSON.parse(result)
    if (data.history) {
      response.history = new Map<string, Blob>()
      for (const name of response.entries) {
        const key = 'branch-history/' + name
        const file = data.files.get(key) ?? new Blob([new Uint8Array(py.FS.readFile('/worlds/' + data.id + '/' + key))])
        response.history.set(key, file)
      }
    }
    self.postMessage(response)
  } catch (error) { self.postMessage({ error: String(error) }) }
}
