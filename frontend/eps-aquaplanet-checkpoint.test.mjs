import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openAquaplanetCheckpointStore } from './eps-aquaplanet-checkpoint.mjs'

const plan = { engine: 'fixture', browser: 'fixture', stepS: 900, snow: true }
const adapter = { vendor: 'fixture' }
const result = day => ({ day, checkpointText: `state-${day}`, sample: { day, finalWaterKgPerM2: 10 + day }, adapter })

test('resumes from the last committed day and replaces uncommitted statistics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eps-checkpoint-'))
  try {
    const fresh = await openAquaplanetCheckpointStore(directory, plan)
    assert.equal(fresh.savedDay, 0)
    await assert.rejects(fresh.saveDay(result(2)), /out-of-order/)
    await fresh.saveDay(result(1))
    const pending = join(directory, 'day-000002.json')
    await writeFile(pending, 'orphaned sample', 'utf8')
    const resumed = await openAquaplanetCheckpointStore(directory, plan)
    assert.equal(resumed.savedDay, 1)
    assert.equal(resumed.checkpointText, 'state-1')
    assert.deepEqual(resumed.checkpointAdapter, adapter)
    await resumed.saveDay(result(2))
    assert.deepEqual(JSON.parse(await readFile(pending, 'utf8')), result(2).sample)
    assert.equal((await openAquaplanetCheckpointStore(directory, plan)).checkpointText, 'state-2')
    await writeFile(join(directory, 'day-000001.json'), JSON.stringify({ day: 1, finalWaterKgPerM2: 90 }) + '\n', 'utf8')
    await assert.rejects(openAquaplanetCheckpointStore(directory, plan), /daily report chain does not match/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('keeps v1 checkpoints readable without declaring their earlier reports verified', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eps-checkpoint-'))
  try {
    const latest = join(directory, 'latest.json')
    const first = result(1)
    const report = JSON.stringify(first.sample) + '\n'
    const hash = bytes => createHash('sha256').update(bytes).digest('hex')
    const payload = JSON.stringify({ planText: JSON.stringify({ formatVersion: 1, ...plan }), day: 1,
      checkpointText: first.checkpointText, adapter, sampleDigest: hash(report) })
    await writeFile(join(directory, 'day-000001.json'), report, 'utf8')
    await writeFile(latest, JSON.stringify({ payload, sha256: hash(payload) }), 'utf8')
    const resumed = await openAquaplanetCheckpointStore(directory, plan)
    await resumed.saveDay(result(2))
    const saved = JSON.parse(JSON.parse(await readFile(latest, 'utf8')).payload)
    assert.equal(JSON.parse(saved.planText).formatVersion, 1)
    assert.equal(saved.reportChainSha256, undefined)
    assert.equal((await openAquaplanetCheckpointStore(directory, plan)).savedDay, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects changed physics and corrupt checkpoint or statistics', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eps-checkpoint-'))
  try {
    const store = await openAquaplanetCheckpointStore(directory, plan)
    await store.saveDay(result(1))
    await assert.rejects(openAquaplanetCheckpointStore(directory, { ...plan, snow: false }), /run parameters do not match/)
    await assert.rejects(openAquaplanetCheckpointStore(directory, { ...plan, cloudOpticsFit: {
      visibleBackscatter: 0.08, nearInfraredBackscatter: 0.07, nearInfraredAbsorption: 0.005,
    } }), /run parameters do not match/)
    await writeFile(join(directory, 'day-000001.json'), '{}', 'utf8')
    await assert.rejects(openAquaplanetCheckpointStore(directory, plan), /daily statistics do not match/)
    await writeFile(join(directory, 'latest.json'), '{}', 'utf8')
    await assert.rejects(openAquaplanetCheckpointStore(directory, plan), /checksum does not match/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('does not resume a stock integration under a different emitted worker build', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eps-checkpoint-'))
  try {
    const workerBuild = { entry: 'stockCoupled.js', sha256: 'a'.repeat(64), viteVersion: 'fixture' }
    const stockPlan = { ...plan, mode: 'stock-coupled', workerBuild }
    await (await openAquaplanetCheckpointStore(directory, stockPlan)).saveDay(result(1))
    assert.equal((await openAquaplanetCheckpointStore(directory, stockPlan)).savedDay, 1)
    await assert.rejects(openAquaplanetCheckpointStore(directory, { ...stockPlan,
      workerBuild: { ...workerBuild, sha256: 'b'.repeat(64) } }), /run parameters do not match/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
