/** Encode Float64Array payloads as base64 bytes inside a JSON checkpoint. */
export function encodeCheckpointArrays(checkpoint: object) {
  return JSON.stringify(checkpoint, (_key, value: unknown) => {
    if (!(value instanceof Float64Array)) return value
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 16_384) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 16_384))
    }
    return { float64Bytes: btoa(binary) }
  })
}

/** Decode JSON and reconstruct typed arrays from their saved float64 bytes. */
export function decodeCheckpointArrays(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (!value || typeof value !== 'object' || !('float64Bytes' in value)) return value
    if (typeof value.float64Bytes !== 'string') throw new TypeError('Invalid checkpoint array')
    const bytes = Uint8Array.from(atob(value.float64Bytes), character => character.charCodeAt(0))
    return new Float64Array(bytes.buffer)
  })
}
