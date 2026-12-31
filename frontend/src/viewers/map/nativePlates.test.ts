import { describe, expect, it } from 'vitest'
import { nativePlates } from './nativePlates'

const encode = (data: Float32Array | Uint16Array) => btoa(String.fromCharCode(...new Uint8Array(data.buffer)))
// A rotated octahedron has a plate boundary through the middle of a lookup bin.
const angle = 0.013, s = Math.sin(angle), c = Math.cos(angle)
const rows = [-1, 1].flatMap(x => [-1, 1].flatMap(y => [-1, 1].map(z => ({
  id: [x, y, z].join(','),
  surface: {
    grid: 'test',
    xyz_f32le: encode(new Float32Array([x*c, 0, x*s, 0, y, 0, -z*s, 0, z*c])),
    triangles_u16le: encode(new Uint16Array(x*y*z > 0 ? [0, 1, 2] : [0, 2, 1])),
  },
}))))

describe('native plate cover', () => {
  it('uses the spherical boundary even within one bin, near poles and across the date line', () => {
    const cover = nativePlates(rows, 'test', new Map())!
    const edge = angle * 180 / Math.PI
    expect(cover.pick(edge - 0.001, 30)).toBe('1,1,-1')
    expect(cover.pick(edge + 0.001, 30)).toBe('1,1,1')
    expect(cover.pick(179.9, -25)).toBe('-1,-1,1')
    expect(cover.pick(-179.9, -25)).toBe('-1,-1,1')
    expect(cover.pick(-47, 89.99)).toBe('1,1,-1')
    cover.tex.dispose()
  })

  it('rejects partial, unreadable and mismatched catalogs as a whole', () => {
    expect(nativePlates(rows, 'other', new Map())).toBeNull()
    expect(nativePlates([...rows, { id: 'missing' }], 'test', new Map())).toBeNull()
    const bad = { ...rows[0], surface: { ...rows[0].surface, xyz_f32le: '!' } }
    expect(nativePlates([bad], 'test', new Map())).toBeNull()
  })
})
