import type { TFunction } from 'i18next'

type Problem = 'missing' | 'unavailable' | 'network' | 'invalid' | 'http'

export class StaticDataError extends Error {
  constructor(readonly problem: Problem, readonly status?: number, readonly cause?: Error) {
    super(cause?.message ?? `Static data: ${problem}${status ? ` (HTTP ${status})` : ''}`)
  }

  static response(status: number) {
    if (status === 404 || status === 410) return new StaticDataError('missing', status)
    return new StaticDataError(status >= 500 || status === 429 ? 'unavailable' : 'http', status)
  }
}

export function worldLoadError(error: Error, t: TFunction<'worlds'>): string {
  if (!(error instanceof StaticDataError)) return error.message
  const problem = error.problem === 'network' && globalThis.navigator?.onLine === false
    ? 'offline' : error.problem
  return t(`status.staticData.${problem}`, { status: error.status })
}
