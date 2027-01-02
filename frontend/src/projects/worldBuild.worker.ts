import { maxWorldGridCells } from '../api/worldParameters'
import { buildProof } from './buildProof'
import type { BuildPlan, BuildStage, BuildStep } from '../api/buildJobs'
import { installBrowserGridSolver, loadBrowserSolver } from '../playground/browserSolverRuntime'
import type { BrowserWorldBuild } from './elevationProject'
import type { MapResultMetadata } from '../api/resultContract'
import type { TerrainReuse } from './worldUpgrade'
import type { PyodideInterface } from 'pyodide'

export type BuildEvent = Pick<BuildStage, 'engine' | 'layer' | 'state' | 'errors' | 'bootstrap' | 'warning'> & {
  planned_steps: string[] | null
  step: (Pick<BuildStep, 'name' | 'completed' | 'total' | 'pass_number'> & { plan: string[] | null }) | null
}
type Inputs = { id: string; files: Map<string, Blob> }
export type WorldBuildRequest = Inputs & {
  runtime: string; solver: string; inputHash: string
  planOnly?: boolean; origins?: Map<string, Blob>; inheritedSeeds?: Record<string, number>
  reuse?: Map<string, Blob>; startLayer?: string; forkLayer?: string; seed?: number
  checkpoint?: boolean; resume?: Map<string, Blob>
  terrain?: Inputs; checkOnly?: boolean; prepareEps?: { planet: string; archive: Blob }
}
export type WorldBuildReply = { plan: BuildPlan } | { event: BuildEvent } | { saving: true } | { build: BrowserWorldBuild }
  | { error: string } | { check: TerrainReuse } | { projected: Map<string, Blob> } | { checkpoint: Map<string, Blob> }

function filesUnder(fs: PyodideInterface['FS'], root: string, directory: string, files: Map<string, Blob>) {
  for (const name of fs.readdir(directory)) {
    if (name.startsWith('.') || name.endsWith('.prev')) continue
    const path = `${directory}/${name}`
    if (fs.isDir(fs.stat(path).mode)) filesUnder(fs, root, path, files)
    else files.set(path.slice(root.length + 1), new Blob([new Uint8Array(fs.readFile(path))]))
  }
}

async function mount(py: PyodideInterface, root: string, files: Map<string, Blob>) {
  for (const [path, blob] of files) {
    if (path.split('/').some(part => !part || part === '..' || part === '.' || part.includes('\\'))) {
      throw new Error('Invalid project path')
    }
    const target = `${root}/${path}`
    py.FS.mkdirTree(target.slice(0, target.lastIndexOf('/')))
    py.FS.writeFile(target, new Uint8Array(await blob.arrayBuffer()))
  }
}

self.onmessage = async ({ data }: MessageEvent<WorldBuildRequest>) => {
  const send = (reply: WorldBuildReply) => self.postMessage(reply)
  try {
    const py = await loadBrowserSolver(data.runtime, data.solver)
    const root = data.terrain ? `/.climate-copy-browser/${data.id}` : `/worlds/${data.id}`
    await mount(py, root, data.files)
    py.globals.set('world_root', root)
    if (data.planOnly && data.origins) {
      await mount(py, root, data.origins)
      py.globals.set('prefix_seeds', JSON.stringify(data.inheritedSeeds ?? {}))
      const plan = JSON.parse(await py.runPythonAsync(`
import sys
from pathlib import Path
sys.path.insert(0, '/solver')
import json
from dreamulator.browser_build import browser_plan
browser_plan(Path(world_root), json.loads(prefix_seeds))
`)) as BuildPlan
      send({ plan })
      return
    }
    if (data.reuse) await mount(py, root, data.reuse)
    if (data.resume) await mount(py, root, data.resume)
    py.globals.set('schedule', JSON.stringify({ start_layer: data.startLayer, fork_layer: data.forkLayer, inherited_seeds: data.inheritedSeeds, seed: data.seed }))
    py.globals.set('resume_build', !!data.resume)
    await installBrowserGridSolver(py, () => {})
    if (data.prepareEps) {
      const { planet, archive } = data.prepareEps
      py.globals.set('eps_planet', planet)
      await mount(py, '/trial', new Map([['orbit.json', archive]]))
      await py.runPythonAsync(`
from dreamulator.gcm.eps_archive import prepare_browser_eps
prepare_browser_eps(Path(world_root), eps_planet, Path('/trial/orbit.json'), Path('/projected/layers/climate/input'))
`)
      const projected = new Map<string, Blob>()
      filesUnder(py.FS, '/projected', '/projected', projected)
      send({ projected })
      return
    }
    if (data.checkOnly) {
      const check = JSON.parse(await py.runPythonAsync(`
from dreamulator.climate_copy import review_terrain_pin
json.dumps(review_terrain_pin(Path(world_root), browser=True))
`)) as TerrainReuse
      send({ check })
      return
    }
    const source = data.terrain ? `/source/${data.terrain.id}` : ''
    if (data.terrain) await mount(py, source, data.terrain.files)
    py.globals.set('terrain_source', source)
    const { solveCivilization } = await import('../civ-core/exchange.mjs')
    py.globals.set('solve_civilization', (request: string) => {
      const read = (path: string) => new Uint8Array(py.FS.readFile(path)).buffer
      return solveCivilization(request, read('/civ-mesh'), read('/civ-raster'))
    })
    py.globals.set('max_cells', maxWorldGridCells)
    py.globals.set('producer_version', __APP_VERSION__)
    py.globals.set('report_build', (raw: string) => {
      const event = JSON.parse(raw) as BuildEvent
      send({ event })
      if (data.checkpoint && event.engine === 'geological' && event.state === 'succeeded') {
        const checkpoint = new Map<string, Blob>()
        for (const path of ['layers/astronomy/derived', 'layers/geological/derived', 'maps']) {
          filesUnder(py.FS, root, root + '/' + path, checkpoint)
        }
        send({ checkpoint })
      }
    })
    const maps = JSON.parse(await py.runPythonAsync(`
from dreamulator.browser_build import build_world
from dreamulator.engine.civilization_grid import install_grid_solver
def solve_civ(request, mesh, raster):
    Path('/civ-mesh').write_bytes(mesh)
    Path('/civ-raster').write_bytes(raster)
    return solve_civilization(request)
install_grid_solver(solve_civ)
build_world(Path(world_root), solve_grid, report_build, max_cells, producer_version,
            terrain_source=Path(terrain_source) if terrain_source else None, resume=resume_build, **json.loads(schedule))
`)) as Record<string, MapResultMetadata>
    if (!Object.keys(maps).length) throw new Error('The build did not produce a global map')
    send({ saving: true })
    // Presentation only. The solver's inputs, result manifests and numerical output stay intact.
    const summary = await py.runPythonAsync(`
from dreamulator.life_overview import life_overview
import json
json.dumps(life_overview(Path(world_root)), allow_nan=False)
`).catch((error: unknown) => {
      console.warn('Life overview unavailable', error)
      return null
    }) as string | null
    const files = new Map<string, Blob>()
    filesUnder(py.FS, root, `${root}/layers`, files)
    filesUnder(py.FS, root, `${root}/maps`, files)
    for (const name of data.files.keys()) if (name.startsWith('layers/')) files.delete(name)
    if (summary) files.set('layers/civilization/derived/life_summary.json', new Blob([summary], { type: 'application/json' }))
    const profile = JSON.parse(py.FS.readFile(`${root}/build_profile.json`, { encoding: 'utf8' }))
    profile.browser_cache = await buildProof(files, data.files.get('world.yaml')!)
    if (data.seed != null) profile.temporary_seed = data.seed
    if (data.inheritedSeeds && Object.keys(data.inheritedSeeds).length) profile.inherited_seeds = data.inheritedSeeds
    files.set('build_profile.json', new Blob([JSON.stringify(profile)], { type: 'application/json' }))
    send({ build: { inputHash: data.inputHash, savedAt: new Date().toISOString(), maps, files } })
  } catch (error) {
    send({ error: String(error) })
  }
}
