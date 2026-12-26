import { openNativeSurface } from '../td-core/nativeSurface.ts'

export async function readTerrainPreview(url: (file: string) => string, planet: string, parent: string) {
  const fetchFile = async (file: string) => {
    const response = await fetch(url(file), { cache: 'no-cache' })
    if (!response.ok) throw new Error(`terrain_preview_${response.status}`)
    return response.blob()
  }
  try {
    const index = JSON.parse(await (await fetchFile('index.json')).text())
    if (index.parent !== parent || !/^[a-f0-9]{64}$/.test(parent)
        || !/^[a-f0-9]{64}$/.test(index.revision)) return null
    const surface = await openNativeSurface(
      file => fetchFile(file === 'native.json' ? `${index.revision}.json` : file), index.revision,
    )
    const { manifest } = surface
    const records = Object.values(manifest.records)
    if (manifest.planet !== planet || manifest.root_revision !== parent
        || !records.some(record => record.state === 'candidate')
        || records.some(record => record.state === 'adopted')) return null
    await Promise.all(records.map(record => surface.asset(record)))
    return surface
  } catch {
    return null
  }
}
