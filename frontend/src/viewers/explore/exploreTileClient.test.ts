import { expect, it } from 'vitest'
import { shouldRefreshTiles } from './exploreTileClient'

it('keeps only decoded local ground in place when global truth arrives', () => {
  const flights = new Map([['here', true], ['failed', false]])
  expect(shouldRefreshTiles('truthReady', 'ground', 'here', flights)).toBe(false)
  for (const current of [undefined, 'failed', 'pending']) {
    expect(shouldRefreshTiles('truthReady', 'ground', current, flights)).toBe(true)
  }
  for (const regime of ['orbit', 'fly', 'space'] as const) {
    expect(shouldRefreshTiles('truthReady', regime, 'here', flights)).toBe(true)
  }
  expect(shouldRefreshTiles('repoWindow', 'ground', 'here', flights)).toBe(true)
})
