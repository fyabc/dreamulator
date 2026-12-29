// One replaceable slot per resource type per origin. A change of world or release reuses a
// slot only when the exported bytes match. Never cache browser projects.
const LIMIT = 56 * 1024 * 1024
const HASH = 'x-dreamulator-sha256'

export async function cachedMapAsset(
  file: string, digest: string | undefined, download: () => Promise<Blob | null>, signal?: AbortSignal,
): Promise<Blob | null> {
  if (!digest || !/^[a-f0-9]{64}$/.test(digest) ||
    (file !== 'truth.png' && file !== 'cvt_mesh.msgpack.gz' && file !== 'explore-surface.msgpack.gz')) return download()
  const key = '/__dreamulator_map__/' + file
  let cache: Cache | undefined
  signal?.throwIfAborted()
  try {
    cache = await caches.open('dreamulator-published-maps-v1')
    const hit = await cache.match(key)
    if (hit?.headers.get(HASH) === digest) {
      const blob = await hit.blob()
      signal?.throwIfAborted()
      return blob
    }
  } catch {
    // Cache storage may be disabled, empty or evicted.
    signal?.throwIfAborted()
  }
  const blob = await download()
  // A stale optional projection must fall back to the authoritative mesh.
  if (file === 'explore-surface.msgpack.gz' && blob && crypto.subtle) {
    if (await checksum(blob) !== digest) throw new Error('Explorer surface version mismatch')
    signal?.throwIfAborted()
    if (cache && blob.size <= LIMIT) void put(cache, key, digest, blob).catch(() => {})
  } else if (cache && blob && blob.size <= LIMIT) {
    // Do not block rendering or cache mixed-version responses during deploys.
    void checksum(blob).then(actual => {
      if (actual === digest) return put(cache, key, digest, blob)
    }).catch(() => { /* quota or storage unavailable */ })
  }
  return blob
}

async function checksum(blob: Blob) {
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}

function put(cache: Cache, key: string, digest: string, blob: Blob) {
  return cache.put(key, new Response(blob, { headers: { [HASH]: digest } }))
}
