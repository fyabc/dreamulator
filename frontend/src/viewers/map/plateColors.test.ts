import { describe, expect, it } from 'vitest'
import { plateColors } from './plateColors'
import { PLATE_COLORS } from './utils/colorScales'

const cell = (id: number, plate_id: string | null, ...neighbors: number[]) => ({ id, plate_id, neighbors })

describe('tectonic plate map colours', () => {
  it('separates adjacent plates even when their encounter indices differ by a palette cycle', () => {
    const cells = Array.from({ length: PLATE_COLORS.length + 1 }, (_, i) => cell(i, 'p' + i))
    const last = cells.length - 1
    cells[0].neighbors.push(last)
    cells[last].neighbors.push(0)
    const colors = plateColors(cells)
    expect(colors.size).toBe(cells.length)
    expect(colors.get('p0')).not.toBe(colors.get('p' + last))
    expect(new Set(colors.values()).size).toBeGreaterThan(20)
  })

  it('uses grid adjacency across seams, including one-sided and reordered sparse ids', () => {
    const cells = [
      cell(20, 'a', 11, 54), cell(11, 'b', 54, 32), cell(54, 'c', 32),
      cell(32, 'd', 20, 10), cell(10, 'a', 54), cell(66, null, 11),
    ]
    const colors = plateColors(cells)
    expect(colors.size).toBe(4)
    expect(new Set(colors.values()).size).toBe(4)
    expect(plateColors([...cells].reverse())).toEqual(colors)
    expect(plateColors(cells)).toBe(colors)
  })

  it('assigns one swatch per plate even without motion, skipping unassigned cells', () => {
    const colors = plateColors([cell(0, null, 1), cell(1, 'x', 0, 2), cell(2, 'x', 1)])
    expect(colors.size).toBe(1)
    expect(PLATE_COLORS).toContain(colors.get('x'))
    expect(plateColors([]).size).toBe(0)
  })
})
