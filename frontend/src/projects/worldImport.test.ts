import { describe, expect, it, vi } from 'vitest'
import type { LocalProject } from './elevationProject'
import { creationRules, isCreationTitle, isCreationWorldId } from './worldCreation'
import { copyWorldBackup, previewConflict, suggestCopy } from './worldImport'
import { projectIds, getProject, addProject } from './projectStore'
import { removeLocalBranch } from './browserBranches'
import { climatePin, jsonBlob, pinMetadata, readCreationSnapshot, sha256, writeCreationSnapshot } from './creationSnapshot'

vi.mock('./projectStore', () => ({ projectIds: vi.fn(), getProject: vi.fn(), addProject: vi.fn(), copyRevision: () => 'checked' }))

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

describe('promoting a local branch', () => {
  it('resolves parent files, changes identity and retires only the selected child', async () => {
    const world = 'world.yaml'
    const terrain = 'layers/geological/input/terrain_config.yaml'
    const weather = 'layers/climate/input/climate_forcing.yaml'
    const base = new Map([[world, jsonBlob({ metadata: { name: source.id } })], [terrain, jsonBlob({ num_cells: 216 })]])
    const pin = new Blob(['field'])
    const inputs = new Map([[terrain, jsonBlob({ num_cells: 384 })], [climatePin, pin],
      [pinMetadata, jsonBlob({ source: 'ourwebeps', sha256: await sha256(pin) })]])
    const common = { created: '2027-01-01', fork_layer: 'climate' }
    const root: LocalProject = { ...source, creationSnapshot: await writeCreationSnapshot(source.id, base),
      documents: { 'documents/story.md': 'story' }, branches: [
        { ...common, name: 'land', parent: null, fork_layer: 'geological', climate_source: 'engine',
          inputs: new Map([[terrain, inputs.get(terrain)!]]) },
        { ...common, name: 'fixed', parent: 'land', climate_source: 'gcm',
          inputs: new Map([[climatePin, pin], [pinMetadata, inputs.get(pinMetadata)!]]) },
        { ...common, name: 'air', parent: 'fixed', climate_source: 'engine',
          inputs: new Map([[weather, jsonBlob({ rotation_period_days: 2 })]]) },
      ] }
    vi.mocked(getProject).mockResolvedValue(root)
    const target = { id: 'coast', name: 'Coast' }
    await expect(removeLocalBranch(root.id, 'land', target)).rejects.toThrow('dependent')
    expect(addProject).not.toHaveBeenCalled()
    await removeLocalBranch(root.id, 'air', target)
    const [copy, reviewed] = vi.mocked(addProject).mock.calls[0]
    expect(reviewed).toEqual({ id: root.id, revision: 'checked', promotedBranch: 'air' })
    expect(copy.branches).toBeUndefined()
    expect(copy.documents).toEqual(root.documents)
    const restored = await readCreationSnapshot(copy.creationSnapshot!)
    expect((await restored.parse(world)).metadata.name).toBe('coast')
    expect(await restored.parse(terrain)).toEqual({ num_cells: 384 })
    expect(await restored.parse(weather)).toEqual({ rotation_period_days: 2 })
    expect(restored.files.has(climatePin)).toBe(false)
    expect(restored.files.has(pinMetadata)).toBe(false)
    expect(root.branches![1].inputs.has(climatePin)).toBe(true)

    vi.mocked(getProject).mockResolvedValue({ ...root, branches: root.branches!.slice(0, 2) })
    await removeLocalBranch(root.id, 'fixed', { id: 'fixed-world', name: 'Fixed' })
    const fixed = await readCreationSnapshot(vi.mocked(addProject).mock.calls[1][0].creationSnapshot!)
    expect(await fixed.files.get(climatePin)?.text()).toBe('field')
    expect(fixed.files.has(pinMetadata)).toBe(true)
  })
})
