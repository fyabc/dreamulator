import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { Plugin } from 'vite'

const require = createRequire(import.meta.url)
const packagePath = require.resolve('pyodide/package.json')
const { version } = require(packagePath) as { version: string }
const distribution = dirname(packagePath)
const runtimeFiles = [
  'pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json',
]
const mirrors = ['cdn.jsdelivr.net', 'testingcf.jsdelivr.net']
export const ebmPackages = ['numpy', 'scipy', 'pydantic', 'rich', 'msgpack', 'pyyaml', 'pillow', 'astropy']

export const playgroundRuntimePath = `playground-runtime/v${version}/`

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function getWheel(filename: string, checksum: string): Promise<Buffer> {
  const failures: string[] = []
  for (const host of mirrors) {
    try {
      const response = await fetch(`https://${host}/pyodide/v${version}/full/${filename}`, {
        signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (sha256(bytes) !== checksum) throw new Error('SHA-256 mismatch')
      return bytes
    } catch (error) {
      failures.push(`${host}: ${String(error)}`)
    }
  }
  throw new Error(`Could not download ${filename} for the browser climate runtime. ${failures.join('; ')}`)
}

async function prepareRuntime(publicDir: string, fullEbm: boolean): Promise<void> {
  const lock = JSON.parse(await readFile(join(distribution, 'pyodide-lock.json'), 'utf8')) as {
    packages: Record<string, { file_name: string; sha256: string; depends: string[] }>
  }
  const wheels = new Map<string, string>()
  function addWheel(name: string) {
    const wheel = lock.packages[name.toLowerCase().replaceAll('_', '-')]
    if (!wheel) throw new Error(`Pyodide does not publish a locked wheel for ${name}.`)
    if (wheels.has(wheel.file_name)) return
    wheels.set(wheel.file_name, wheel.sha256)
    wheel.depends.forEach(addWheel)
  }
  for (const name of fullEbm ? ebmPackages : ['numpy']) addWheel(name)
  // Carto runs on demand in either build. Keep these out of the EBM start-up list.
  for (const name of ['scipy', 'matplotlib']) addWheel(name)
  const simplex = 'opensimplex-0.4.5.1-py3-none-any.whl'
  const lockfile = await readFile(join(publicDir, '../../uv.lock'), 'utf8')
  const entry = lockfile.split('\n').find(line => line.includes('/' + simplex + '"'))
  const url = entry?.match(/url = "([^"]+)"/)?.[1]
  const sha = entry?.match(/sha256:([a-f0-9]{64})/)?.[1]
  if (!url?.startsWith('https://files.pythonhosted.org/') || !sha) throw new Error('Missing opensimplex wheel in uv.lock')
  wheels.set(simplex, sha)
  const target = join(publicDir, playgroundRuntimePath)
  const files = [...runtimeFiles, ...wheels.keys()]
  const missing = files.filter(file => !existsSync(join(target, file)))
  if (!missing.length) return

  await mkdir(target, { recursive: true })
  const staging = await mkdtemp(join(dirname(publicDir), '.playground-runtime-'))
  try {
    for (const file of missing) {
      const checksum = wheels.get(file)
      const staged = join(staging, file)
      if (file === simplex) {
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
        const bytes = Buffer.from(await response.arrayBuffer())
        if (!response.ok || sha256(bytes) !== sha) throw new Error('Invalid opensimplex wheel')
        await writeFile(staged, bytes)
      } else if (checksum) await writeFile(staged, await getWheel(file, checksum))
      else await copyFile(join(distribution, file), staged)
      await rename(staged, join(target, file))
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export function playgroundRuntime(fullEbm: boolean): Plugin {
  return {
    name: 'dreamulator-playground-runtime',
    configResolved: config => prepareRuntime(config.publicDir, fullEbm),
  }
}
