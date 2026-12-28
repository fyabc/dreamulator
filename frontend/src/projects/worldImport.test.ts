import { describe, expect, it, vi } from 'vitest'
import type { LocalProject } from './elevationProject'
import { creationRules, isCreationTitle, isCreationWorldId } from './worldCreation'
import { copyWorldBackup, previewConflict, suggestCopy } from './worldImport'
import { projectIds, getProject } from './projectStore'

vi.mock('./projectStore', () => ({ projectIds: vi.fn(), getProject: vi.fn() }))

const source: LocalProject = { id: 'my-planet', name: '海岛', updatedAt: 0, layers: [] }

describe('archive import choices', () => {
  it('uses a new ID even for a legacy project with no snapshot', async () => {
    const copy = await copyWorldBackup(source, { name: '  海湾  ', id: 'bay' })
    expect(copy).toMatchObject({ id: 'bay', name: '海湾' })
    expect(source).toMatchObject({ id: 'my-planet', name: '海岛', updatedAt: 0 })
  })

  it('skips local and published IDs, truncating without splitting unicode characters', () => {
    const id = 'a'.repeat(creationRules.idMaxLength)
    const occupied = new Set([id.slice(0, -5) + '-copy', id.slice(0, -7) + '-copy-2'])
    const copy = suggestCopy({ id, name: '🌏'.repeat(120) }, occupied, ' 副本')
    expect(copy.id).toBe(id.slice(0, -7) + '-copy-3')
    expect(copy.name).toBe('🌏'.repeat(115) + ' 副本 3')
    expect(isCreationWorldId(copy.id) && isCreationTitle(copy.name)).toBe(true)
  })

  it('distinguishes display names from IDs and compares legacy IDs case-insensitively', async () => {
    vi.mocked(projectIds).mockResolvedValue(['MY-PLANET', 'my-planet-copy'])
    vi.mocked(getProject).mockResolvedValue({ ...source, id: 'MY-PLANET' })
    expect(await previewConflict({ ...source, id: 'other' }, [])).toBeNull()
    const preview = await previewConflict(source, ['my-planet-copy-2'])
    expect(preview?.target).toBe('MY-PLANET')
    expect(suggestCopy(source, preview!.occupied, ' copy').id).toBe('my-planet-copy-3')
    expect(await previewConflict({ ...source, id: 'demo' }, ['demo'])).toMatchObject({ published: true, target: 'demo' })
  })

  it('refuses to merge attachments into a self-created world or copy them as an independent world', async () => {
    vi.mocked(projectIds).mockResolvedValue([source.id])
    vi.mocked(getProject).mockResolvedValue(source)
    const attachments = { ...source, published: true as const }
    await expect(previewConflict(attachments, [])).rejects.toMatchObject({ reason: 'mismatch' })
    await expect(copyWorldBackup(attachments, { name: 'test', id: 'copy' })).rejects.toThrow()
    vi.mocked(getProject).mockResolvedValue(attachments)
    expect(await previewConflict(attachments, [source.id])).toMatchObject({ existing: attachments, published: true })
  })

  it.each(['my-planet', 'BAD', 'earth', '../other'])('rejects invalid or protected copy ID %s', async id => {
    await expect(copyWorldBackup(source, { name: 'test', id })).rejects.toThrow()
  })
})
