import historyModule from '../../../src/dreamulator/branch_history.py?raw'
import { sha256 } from './projectIO'
import { loadBrowserSolver } from '../playground/browserSolverRuntime'

// Hash immutable blobs in the worker. Only branch metadata and history manifests enter MEMFS on history requests.
self.onmessage = async ({ data }) => {
  try {
    const py = await loadBrowserSolver(data.runtime, data.solver)
    const sizes: Record<string, number> = {}
    const candidates: Record<string, [string, number]> = {}
    const blobs = new Map<string, Blob>()
    for (const [key, blob] of data.files as Map<string, Blob>) {
      if (key.split('/').some(part => !part || part.includes('\\') || part.includes('\0') || part === '..' || part === '.')) throw new Error('invalid')
      if (data.history) {
        if (key.startsWith('branch-history/')) {
          const match = /^branch-history\/([a-f0-9]{64})\.(blob|json)$/.exec(key)
          if (!match) throw new Error('history_invalid')
          if (match[2] === 'blob') {
            if (data.history.action === 'pin' && blobs.has(key) && await sha256(blob) !== match[1]) throw new Error('history_invalid')
            sizes[match[1]] = blob.size
            blobs.set(key, blob)
            continue
          }
        } else {
          if (data.history.action === 'pin') {
            const hash = await sha256(blob)
            candidates[key] = [hash, blob.size]
            blobs.set('branch-history/' + hash + '.blob', blob)
          }
          if (key !== 'world.yaml' && !key.endsWith('/branch.yaml')) continue
        }
      }
      const path = '/worlds/' + data.id + '/' + key
      py.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')))
      py.FS.writeFile(path, new Uint8Array(await blob.arrayBuffer()))
    }
    if (data.history) py.FS.writeFile('/solver/dreamulator/branch_history.py', new TextEncoder().encode(historyModule))
    py.globals.set('index_json', JSON.stringify({ sizes, candidates }))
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
    index = json.loads(index_json)
    history = BranchHistory(world_dir, blob_sizes=index['sizes'])
    if change:
        history.apply_browser(HistoryAction.model_validate(change), index['candidates'])
        history = BranchHistory(world_dir, blob_sizes=history.sizes)
    out['report'] = history.report()
    out['entries'] = [path.name for path in history.root.glob('*.json')] + [key + '.blob' for key in history.sizes]
json.dumps(out)
`)
    const response = JSON.parse(result)
    if (data.history) {
      response.history = new Map<string, Blob>()
      for (const name of response.entries) {
        const key = 'branch-history/' + name
        const file = blobs.get(key) ?? data.files.get(key) ?? new Blob([new Uint8Array(py.FS.readFile('/worlds/' + data.id + '/' + key))])
        response.history.set(key, file)
      }
    }
    self.postMessage(response)
  } catch (error) { self.postMessage({ error: String(error) }) }
}
