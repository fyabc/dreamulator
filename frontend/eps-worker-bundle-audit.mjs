import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build, version as viteVersion } from 'vite'

const frontendRoot = fileURLToPath(new URL('.', import.meta.url))
export const epsSharedRuntimeSources = Object.freeze([
  'src/compute/webGpuDevice.ts',
  'src/climate-core/seaIcePhysics.ts',
])
const workerEntries = {
  wetProbe: 'src/eps/dryWebGpuProbe.worker.ts',
  stockCoupled: 'src/eps/stockCoupledProbe.worker.ts',
  dryLive: 'src/eps/dryLive.worker.ts',
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const portable = path => path.split(sep).join('/')

export async function buildEpsWorkerBundle(frontend = frontendRoot) {
  const root = realpathSync(frontend)
  const core = join(root, 'src', 'eps')
  const sharedModules = new Set(epsSharedRuntimeSources.map(source => join(root, source)))
  if (realpathSync(core) !== core) throw new Error('EPS worker source directory cannot be an external link')

  function localModule(id) {
    if (!isAbsolute(id) || !id.endsWith('.ts') || id.endsWith('.test.ts')) {
      throw new Error(`Unexpected EPS worker runtime module: ${id}`)
    }
    const path = realpathSync(id)
    const fromCore = relative(core, path)
    if (!sharedModules.has(path) && (isAbsolute(fromCore) || fromCore === '..' || fromCore.startsWith(`..${sep}`))) {
      throw new Error(`Unexpected EPS worker runtime module outside src/eps: ${id}`)
    }
    return portable(relative(root, path))
  }

  let audit
  const assets = new Map()
  await build({
    root, configFile: false, publicDir: false, mode: 'production', logLevel: 'silent',
    build: {
      write: false, copyPublicDir: false, sourcemap: false,
      rollupOptions: {
        input: Object.fromEntries(Object.entries(workerEntries).map(([name, path]) => [name, join(root, path)])),
        onwarn(warning, warn) {
          if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(`Unresolved EPS worker runtime import: ${warning.message}`)
          warn(warning)
        },
      },
    },
    plugins: [{
      name: 'eps-worker-bundle-audit',
      generateBundle(_options, bundle) {
        const modules = [...this.getModuleIds()].map(id => {
          if (this.getModuleInfo(id)?.isExternal) throw new Error(`External EPS worker runtime import: ${id}`)
          return localModule(id)
        }).sort()
        const chunks = Object.values(bundle).map(output => {
          if (output.type !== 'chunk') throw new Error(`Unexpected EPS worker bundle asset: ${output.fileName}`)
          const imports = [...output.imports, ...output.dynamicImports].sort()
          if (imports.some(path => !Object.hasOwn(bundle, path))) {
            throw new Error(`EPS worker chunk imports files outside the bundle: ${output.fileName}`)
          }
          const bytes = Buffer.from(output.code, 'utf8')
          assets.set(output.fileName, bytes)
          return { file: output.fileName, entry: output.isEntry ? output.name : null, sha256: sha256(bytes),
            imports, modules: Object.keys(output.modules).map(localModule).sort() }
        }).sort((left, right) => left.file.localeCompare(right.file))
        const entries = chunks.flatMap(chunk => chunk.entry === null ? [] : [chunk.entry]).sort()
        if (entries.join(',') !== Object.keys(workerEntries).sort().join(',')) throw new Error('Missing EPS worker bundle entry')
        audit = { viteVersion, entries: workerEntries,
          modules: Object.fromEntries(modules.map(path => [path, sha256(readFileSync(join(root, path)))])), chunks }
      },
    }],
  })
  if (!audit) throw new Error('Missing EPS worker build output')
  return { audit, assets, sha256: sha256(JSON.stringify(audit)) }
}

export async function auditEpsWorkerBundle(frontend = frontendRoot) {
  return (await buildEpsWorkerBundle(frontend)).audit
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await auditEpsWorkerBundle(), null, 2))
}
