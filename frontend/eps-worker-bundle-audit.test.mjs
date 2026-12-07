import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { auditEpsWorkerBundle, buildEpsWorkerBundle } from './eps-worker-bundle-audit.mjs'

async function fixtures(context, wetWorker) {
  const root = await mkdtemp(join(tmpdir(), 'eps-worker-audit-'))
  context.after(() => rm(root, { force: true, recursive: true }))
  const core = join(root, 'src', 'eps')
  await mkdir(core, { recursive: true })
  await writeFile(join(core, 'dryLive.worker.ts'), 'self.postMessage(1)\n', 'utf8')
  await writeFile(join(core, 'dryWebGpuProbe.worker.ts'), wetWorker, 'utf8')
  await writeFile(join(core, 'stockCoupledProbe.worker.ts'), 'self.postMessage(2)\n', 'utf8')
  return { root, core }
}

test('builds the independent dry, wet and stock-coupled workers without external runtime dependencies', async () => {
  const { audit, assets, sha256 } = await buildEpsWorkerBundle()
  const hash = bytes => createHash('sha256').update(bytes).digest('hex')
  assert.deepEqual(audit.chunks.flatMap(chunk => chunk.entry === null ? [] : [chunk.entry]).sort(), ['dryLive', 'stockCoupled', 'wetProbe'])
  for (const path of ['src/eps/dryCore.ts', 'src/eps/spectralWebGpu.ts', 'src/eps/coupledSpectralVapor.ts', 'src/eps/radiativeAquaplanet.ts',
    'src/eps/stockCoupledStep.ts', 'src/eps/stockAtmosphereStep.ts', 'src/eps/stockSurfaceStep.ts']) {
    assert.match(audit.modules[path], /^[a-f0-9]{64}$/)
  }
  assert.equal(assets.size, audit.chunks.length)
  for (const chunk of audit.chunks) {
    assert(chunk.file.endsWith('.js'))
    assert.equal(hash(assets.get(chunk.file)), chunk.sha256)
  }
  assert.equal(hash(JSON.stringify(audit)), sha256)
})

test('rejects a resolved runtime import outside the EPS core', async context => {
  const { root } = await fixtures(context, 'import { value } from "../reference"; self.postMessage(value)\n')
  await writeFile(join(root, 'src', 'reference.ts'), 'export const value = 3\n', 'utf8')
  await assert.rejects(auditEpsWorkerBundle(root), /outside src\/eps/)
})

test('rejects an unresolved runtime import instead of leaving it external', async context => {
  const { root } = await fixtures(context, 'import { run } from "missing-reference-solver"; run()\n')
  await assert.rejects(auditEpsWorkerBundle(root), /Unresolved EPS worker runtime import:.*missing-reference-solver/)
})

test('rejects a bundled non-code asset rather than silently inlining it', async context => {
  const { root, core } = await fixtures(context, 'import payload from "./reference.txt?raw"; self.postMessage(payload)\n')
  await writeFile(join(core, 'reference.txt'), 'test runtime payload\n', 'utf8')
  await assert.rejects(auditEpsWorkerBundle(root), /Unexpected EPS worker runtime module/)
})
