import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'

const sha256 = value => createHash('sha256').update(value).digest('hex')
const emptyReportChain = '0'.repeat(64)
const appendReportDigest = (chain, digest) => sha256(chain + digest)

export async function aquaplanetEngineDigest(frontend) {
  const root = join(frontend, 'src/eps')
  const files = (await readdir(root)).filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts')).sort()
  const hash = createHash('sha256')
  for (const name of files) hash.update(name).update('\0').update(await readFile(join(root, name))).update('\0')
  return hash.digest('hex')
}

export async function openAquaplanetCheckpointStore(directory, plan) {
  await mkdir(directory, { recursive: true })
  const encodePlan = formatVersion => JSON.stringify({ formatVersion, ...plan })
  let planText = encodePlan(2)
  let reportChain = emptyReportChain
  const latest = join(directory, 'latest.json')
  async function writeAtomic(path, text) {
    const temporary = `${path}.${process.pid}.tmp`
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, path)
  }
  const samplePath = day => join(directory, `day-${String(day).padStart(6, '0')}.json`)
  let savedDay = 0
  let initial
  try {
    initial = await readFile(latest, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  let checkpointText
  let checkpointAdapter
  if (initial !== undefined) {
    const envelope = JSON.parse(initial)
    if (typeof envelope.payload !== 'string' || sha256(envelope.payload) !== envelope.sha256) {
      throw new Error('Aquaplanet checkpoint checksum does not match')
    }
    const record = JSON.parse(envelope.payload)
    if (record.planText === encodePlan(1)) {
      planText = record.planText
      reportChain = undefined
    } else if (record.planText !== planText) {
      throw new Error('Aquaplanet checkpoint browser, code or run parameters do not match')
    }
    if (!Number.isSafeInteger(record.day) || record.day <= 0 || typeof record.checkpointText !== 'string' || !record.adapter) {
      throw new Error('Invalid aquaplanet checkpoint header')
    }
    const sample = await readFile(samplePath(record.day))
    if (sha256(sample) !== record.sampleDigest) throw new Error('Aquaplanet checkpoint daily statistics do not match')
    if (reportChain !== undefined) {
      for (let day = 1; day < record.day; day++) {
        reportChain = appendReportDigest(reportChain, sha256(await readFile(samplePath(day))))
      }
      reportChain = appendReportDigest(reportChain, record.sampleDigest)
      if (reportChain !== record.reportChainSha256) throw new Error('Aquaplanet checkpoint daily report chain does not match')
    }
    savedDay = record.day
    checkpointText = record.checkpointText
    checkpointAdapter = record.adapter
  }
  return {
    checkpointText, checkpointAdapter, savedDay,
    async saveDay({ day, checkpointText: text, sample, adapter }) {
      if (day !== savedDay + 1 || sample?.day !== day || typeof text !== 'string' || !adapter) {
        throw new Error('Cannot save an out-of-order or incomplete aquaplanet day')
      }
      const report = JSON.stringify(sample) + '\n'
      const sampleDigest = sha256(report)
      const nextChain = reportChain === undefined ? undefined : appendReportDigest(reportChain, sampleDigest)
      const payload = JSON.stringify({ planText, day, checkpointText: text, adapter, sampleDigest, reportChainSha256: nextChain })
      await writeAtomic(samplePath(day), report)
      await writeAtomic(latest, JSON.stringify({ sha256: sha256(payload), payload }) + '\n')
      reportChain = nextChain
      savedDay = day
    },
  }
}
