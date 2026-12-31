import { expect, it } from 'vitest'
import { hasDesignRecord } from './designNotes'

it('hides blank drafts, preserving decisions, content and older catalogs', () => {
  expect(hasDesignRecord({ has_content: false, status: 'draft' })).toBe(false)
  expect(hasDesignRecord({ has_content: true })).toBe(true)
  expect(hasDesignRecord({})).toBe(true)
  expect(hasDesignRecord({ has_content: false, type: 'decision' })).toBe(true)
  for (const status of ['certified-current', 'accepted', 'superseded', 'deprecated']) {
    expect(hasDesignRecord({ has_content: false, status })).toBe(true)
  }
})
