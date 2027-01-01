import { parseDocument } from 'yaml'
import { jsonBlob, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'
import { isCreationWorldId } from './worldCreation'

export type UpgradeOption = 'orientation' | 'plates'
type Profile = {
  planet: string | null; algorithm: string; cells: number; section: string; explicit: boolean; imported: boolean
  values: Record<string, number>; orientation: Record<string, number | null>
  observer: 'planet' | 'locked' | 'satellite' | 'noBody'
}
export type TerrainReuse = {
  pinned?: boolean; pin_revision?: string; pin_json?: string
  status: 'ready' | 'changed' | 'invalid' | 'unknown' | 'unsupported'
  step: 'origin' | 'inputs' | 'upstream' | 'astronomy' | 'grid' | 'geological' | 'native' | 'complete'
  face_size?: number; face_pixels?: number; planet?: string; layer?: 'astronomy' | 'geological'
}
export type CopyImpact = {
  documents: number; merged: number; bytes: number; available: number | null
  regions: number; cities: number; trials: number; branches: number
  origin: import('./buildOrigin').BuildOrigin
}
export type UpgradeReport = {
  migration?: CopyImpact
  current: Profile; target: Profile; missing: Record<string, number>; options: UpgradeOption[]
  plates: 'same' | 'imported' | 'custom' | 'inactive' | 'optional' | 'unsupported'
  protected: boolean; revision: string
}
export type UpgradeRequest = { name: string; options: UpgradeOption[]; template: string; revision: string; inputs_only?: boolean }

const sky = 'layers/astronomy/input/stellar.yaml'
const terrain = 'layers/geological/input/terrain_config.yaml'
const filesForCheck = ['world.yaml', sky, terrain, ...['planets', 'geography', 'elevation_imports']
  .map(file => 'layers/geological/input/' + file + '.yaml')]

type Catalog = Record<string, { inputs: Record<string, string> }>
type Reports = Record<string, UpgradeReport>
let lastCheck: { catalog: Catalog; revision: string; reports: Reports } | undefined

export async function inspectBrowserWorld(archive: Blob, catalog: Catalog, template: string,
  runtime: string, solver: string, signal?: AbortSignal) {
  const revision = await sha256(archive)
  if (lastCheck?.revision === revision && lastCheck.catalog === catalog) return lastCheck.reports[template]
  const snapshot = await readCreationSnapshot(archive)
  const inputs: Record<string, string> = {}
  for (const file of filesForCheck) {
    const blob = snapshot.files.get(file)
    if (blob) inputs[file] = await blob.text()
  }
  const references = Object.values(catalog).map(entry => Object.fromEntries(
    filesForCheck.filter(file => entry.inputs[file]).map(file => [file, entry.inputs[file]])))
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./worldUpgrade.worker.ts', import.meta.url), { type: 'module' })
  let abort: () => void
  try {
    const results = await new Promise<UpgradeReport[]>((resolve, reject) => {
      abort = () => reject(new DOMException('Cancelled', 'AbortError'))
      signal?.addEventListener('abort', abort, { once: true })
      worker.onerror = event => reject(new Error(event.message))
      worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data)
      worker.postMessage({ inputs, references, runtime, solver })
    })
    const reports = Object.fromEntries(Object.keys(catalog).map((id, i) => [id, { ...results[i], revision }]))
    lastCheck = { catalog, revision, reports }
    return reports[template]
  } finally {
    worker.terminate()
    signal?.removeEventListener('abort', abort!)
  }
}

/** The report is produced by the Python checker. Edit only the reviewed paths in a fresh snapshot. */
export async function copyBrowserWorld(archive: Blob, report: UpgradeReport, request: UpgradeRequest) {
  if (request.revision !== report.revision || await sha256(archive) !== report.revision) throw new Error('stale')
  if (report.protected || !isCreationWorldId(request.name) || !request.options.length ||
      request.options.some(option => !report.options.includes(option))) throw new Error('invalid')
  const { files, parse } = await readCreationSnapshot(archive)
  for (const option of request.options) {
    const path = option === 'plates' ? terrain : sky
    const doc = parseDocument(await files.get(path)!.text())
    if (doc.errors.length) throw doc.errors[0]
    if (option === 'plates') {
      const section = report.current.section
      // The optional trial is independent of the template's default generator.
      doc.setIn(section ? [section, 'plate_algorithm'] : ['plate_algorithm'], 'material')
    } else {
      const index = doc.toJS().bodies.findIndex((body: { id: string }) => body.id === report.current.planet)
      for (const [field, angle] of Object.entries(report.missing)) {
        const key = ['bodies', index, field]
        if (index < 0 || doc.getIn(key) != null) throw new Error('stale')
        doc.setIn(key, angle)
      }
    }
    files.set(path, new Blob([doc.toString()]))
  }
  const root = await parse('world.yaml')
  const now = new Date().toISOString()
  Object.assign(root.metadata, { name: request.name, description: request.name, created: now, modified: now })
  files.set('world.yaml', jsonBlob(root))
  return writeCreationSnapshot(request.name, files)
}
