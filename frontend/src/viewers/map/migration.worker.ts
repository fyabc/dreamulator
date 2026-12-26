import { solveMigration, type migrationGraph, type Scenario } from './migration'

type Request = { graph: ReturnType<typeof migrationGraph>; scenario: Scenario }
self.onmessage = ({ data }: MessageEvent<Request>) => {
  const result = solveMigration(data.graph, data.scenario)
  self.postMessage(result, { transfer: Object.values(result).flatMap(a => typeof a === 'number' ? [] : [a.buffer]) })
}
