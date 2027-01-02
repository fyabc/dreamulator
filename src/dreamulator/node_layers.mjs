// Render one CLI selection with the same typed arrays and raster functions as MapExportButton.
import { readFileSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { pathToFileURL } from 'node:url'

// The wheel keeps the JSON registries in dreamulator/map, outside the TS tree.
// Resolve the same three imports against the installed package in both layouts.
const registries = new Map(['cube_geometry', 'layer_export', 'palettes'].map(
  name => [name + '.json', new URL('./map/' + name + '.json', import.meta.url).href],
))
registerHooks({
  resolve(specifier, context, nextResolve) {
    const file = specifier.split('/').pop()
    if (specifier.endsWith('/src/dreamulator/map/' + file) && registries.has(file)) {
      return { url: registries.get(file), shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})

const source = pathToFileURL(process.argv[2] + '/')
const load = name => import(new URL(name + '.ts', source))
const { readElevationPng } = await load('packs/elevationRaster')
const { meshTextureDimensions } = await load('map/elevationSource')
const { cellArrays, fillCellIdMap } = await load('map/cellIdRaster')
const { prepareClimateRaster, renderClimateRaster } = await load('map/climateDownscale')
const { northFirst, terrainPixels } = await load('map/mapExport')
const input = JSON.parse(readFileSync('input.json', 'utf8'))
const { layers, width, columns, water, grid, seaLevelM, minM, maxM } = input
const raster = await readElevationPng(new Blob([readFileSync(input.elevation)]), 0, 1)
const terrain = { width: raster.width, height: raster.height, elevation: raster.values, minM, maxM, seaLevelM }
const size = meshTextureDimensions(input.meta)
const height = width / 2

function readCells() {
  const data = readFileSync('cells.bin')
  const values = new Float64Array(data.buffer, data.byteOffset, data.byteLength / 8)
  const cells = water.map((water_class, i) => {
    const cell = { water_class }
    for (let j = 0; j < columns.length; j++) cell[columns[j]] = values[j * water.length + i]
    return cell
  })
  const ids = fillCellIdMap(grid ?? cellArrays({ cells }), size.width, size.height)
  return { cells, ids }
}

const metadata = {}
let mesh
for (const id of layers) {
  let pixels
  if (id === 'terrain') {
    pixels = terrainPixels(id, terrain, width)
    metadata[id] = { source_pixels: [raster.width, raster.height], scale_m: [minM, maxM], sea_level_m: seaLevelM }
  } else {
    mesh ??= readCells()
    const job = prepareClimateRaster(id, mesh.cells, mesh.ids, size.width, size.height,
      width, height, seaLevelM, terrain, null, null)
    if (!job) throw new Error('No usable data for ' + id)
    pixels = northFirst({ data: renderClimateRaster(job), width, height })
    metadata[id] = { scale: job.scale, interpolation: 'spherical-climate-grid' }
  }
  if (!pixels.some((v, i) => i % 4 === 3 && v !== 0)) throw new Error('Empty layer: ' + id)
  writeFileSync(id + '.rgba', pixels)
}
writeFileSync('layers.json', JSON.stringify(metadata))
