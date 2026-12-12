/** Encode floating-point array payloads as base64 bytes inside a JSON checkpoint. */
export function encodeCheckpointArrays(checkpoint: object) {
  return JSON.stringify(checkpoint, (_key, value: unknown) => {
    if (!(value instanceof Float64Array) && !(value instanceof Float32Array)) return value
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 16_384) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384))
    }
    return value instanceof Float64Array ? { float64Bytes: btoa(binary) } : { float32Bytes: btoa(binary) }
  })
}

/** Decode JSON and reconstruct typed arrays from their saved bytes. */
export function decodeCheckpointArrays(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (!value || typeof value !== 'object') return value
    const format = 'float64Bytes' in value ? 'float64Bytes' : 'float32Bytes' in value ? 'float32Bytes' : null
    if (!format) return value
    const encoded = (value as Record<string, unknown>)[format]
    if (typeof encoded !== 'string') throw new TypeError('Invalid checkpoint array')
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0))
    return format === 'float64Bytes' ? new Float64Array(bytes.buffer) : new Float32Array(bytes.buffer)
  })
}
