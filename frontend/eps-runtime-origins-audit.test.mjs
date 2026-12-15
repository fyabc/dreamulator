import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { verifyEpsRuntimeOrigins } from './eps-runtime-origins-audit.mjs'
import { auditEpsWorkerBundle } from './eps-worker-bundle-audit.mjs'

test('registers every EPS runtime module and records transitive reachability by entry', async () => {
  const audit = await auditEpsWorkerBundle()
  const inventory = JSON.parse(await readFile(new URL('./eps-runtime-origins.json', import.meta.url), 'utf8'))
  const coverage = verifyEpsRuntimeOrigins(audit, inventory)
  assert.deepEqual(Object.keys(coverage.modules), Object.keys(audit.modules))
  assert.deepEqual(coverage.modules['src/eps/stockOceanIce.ts'], {
    sha256: audit.modules['src/eps/stockOceanIce.ts'], group: 'surface-reservoirs',
  })
  assert.equal(coverage.modules['src/climate-core/seaIcePhysics.ts'].group, 'shared-sea-ice')
  assert(coverage.entries.stockCoupled.includes('src/climate-core/seaIcePhysics.ts'))
  assert(coverage.entries.stockCoupled.includes('src/eps/stockCoupledStep.ts'))
  assert(coverage.entries.stockCoupled.includes('src/eps/spectralWebGpu.ts'))
  for (const modules of Object.values(coverage.entries)) {
    assert(modules.includes('src/compute/webGpuDevice.ts'))
  }
  assert(!coverage.entries.dryLive.includes('src/eps/stockCoupledStep.ts'))
})

test('fails on missing, stale or ambiguous provenance instead of silently accepting a changed bundle', () => {
  const module = 'src/eps/stockCoupledStep.ts'
  const audit = { modules: { [module]: 'hash' }, chunks: [{ file: 'stock.js', entry: 'stockCoupled', modules: [module], imports: [] }] }
  const group = { id: 'stock-core', files: ['stockCoupledStep.ts'], basis: 'Independently implemented method.', implementation: 'Fixed input replay.' }
  assert.throws(() => verifyEpsRuntimeOrigins(audit, {
    formatVersion: 1, groups: [{ ...group, files: ['retired.ts'] }],
  }), /missing: src\/eps\/stockCoupledStep\.ts; unused: src\/eps\/retired\.ts/)
  assert.throws(() => verifyEpsRuntimeOrigins(audit, {
    formatVersion: 1, groups: [group, { ...group, id: 'duplicate-core' }],
  }), /Duplicate EPS runtime provenance/)
  assert.throws(() => verifyEpsRuntimeOrigins(audit, {
    formatVersion: 1, groups: [{ ...group, basis: '' }],
  }), /Invalid or duplicate EPS provenance group/)
})
