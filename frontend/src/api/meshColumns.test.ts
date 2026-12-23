import { describe, expect, it, vi } from 'vitest'
import { composeColumnarMesh, composeColumnarMeshAsync } from './meshColumns'

const u32 = (values: number[]) => new Uint8Array(new Uint32Array(values).buffer)
const f64 = (values: number[]) => new Uint8Array(new Float64Array(values).buffer)

function fixture() {
  return {
    format: 'mesh-columns-v1',
    num_cells: 3,
    seed: 77,
    columns: {
      id: { t: 'i', data: u32([0, 1, 2]) },
      elevation: { t: 'd', data: f64([-2.5, NaN, 32]) },
      is_lake: { t: 'b', data: new Uint8Array([0, 1, 2]) },
      plate_id: { t: 's', table: ['a', 'b'], idx: u32([1, 0xffffffff, 0]) },
      domesticable_tags: { t: 'S2', table: [['grain']], idx: u32([0, 0, 0]) },
    },
    vertices: f64([1, 0, 0, 0, 1, 0, 0, 0, 1]),
    regions: { off: u32([0, 3, 5, 5]), idx: u32([2, 1, 0, 1, 2]) },
    neighbors: { off: u32([0, 1, 2, 2]), idx: u32([1, 0]) },
  }
}

describe('columnar mesh assembly', () => {
  it('preserves ordering, nulls and per-cell lists when yielding between batches', async () => {
    const input = fixture()
    const sync = composeColumnarMesh(input)!
    let time = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => time += 20)
    const resume = vi.fn(async () => {})
    vi.stubGlobal('scheduler', { yield: resume })
    try {
      const mesh = (await composeColumnarMeshAsync(input))!
      expect(resume).toHaveBeenCalled()
      expect(mesh).toEqual(sync)
      expect(mesh.cells.map(c => [c.id, c.elevation, c.is_lake, c.neighbors])).toEqual([
        [0, -2.5, false, [1]], [1, null, true, [0]], [2, 32, null, []],
      ])
      expect(mesh.regions.map(r => [r.plate_id, r.vertex_ids])).toEqual([
        ['b', [2, 1, 0]], [null, [1, 2]], ['a', []],
      ])
      expect(mesh.cells[0].domesticable_tags).not.toBe(mesh.cells[1].domesticable_tags)
    } finally {
      vi.unstubAllGlobals()
      clock.mockRestore()
    }
  })

  it('rejects invalid offsets before allocating an index list', async () => {
    const input = fixture()
    input.neighbors.off = u32([0, 0xffffffff, 2, 2])
    expect(() => composeColumnarMesh(input)).toThrow('Invalid mesh index range')
    await expect(composeColumnarMeshAsync(input)).rejects.toThrow('Invalid mesh index range')
  })
})
