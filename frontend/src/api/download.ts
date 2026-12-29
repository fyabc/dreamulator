export type ReportBytes = (received: number) => void

/** Count decoded bytes in the existing response. The export knows the length
 * even when a host omits Content-Length or applies transport compression. */
export async function readBlob(response: Response, report?: ReportBytes): Promise<Blob> {
  if (!report || !response.body || typeof TransformStream === 'undefined') return response.blob()
  let received = 0
  let last = -Infinity
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      received += chunk.byteLength
      const now = performance.now()
      if (now - last >= 150) {
        report(received)
        last = now
      }
      controller.enqueue(chunk)
    },
  }))
  const blob = await new Response(stream, { headers: response.headers }).blob()
  report(blob.size)
  return blob
}
