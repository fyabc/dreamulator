import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
const { solveCivilization } = await import(pathToFileURL(process.argv[2]))
const input = readFileSync(0)
const start = 8 + input.readUInt32LE(0),
  end = start + input.readUInt32LE(4)
const bytes = (a, b) => input.buffer.slice(input.byteOffset + a, input.byteOffset + b)
process.stdout.write(
  solveCivilization(input.toString('utf8', 8, start), bytes(start, end), bytes(end, input.length)),
)
