import { expect, it, vi } from 'vitest'
import { readBlob } from './download'

it('reports bytes before completion without Content-Length, preserving the response', async () => {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const report = vi.fn()
  const response = new Response(new ReadableStream({ start(controller) { stream = controller } }),
    { headers: { 'Content-Type': 'image/png' } })
  const pending = readBlob(response, report)
  stream.enqueue(new Uint8Array([1, 2]))
  await vi.waitFor(() => expect(report).toHaveBeenCalledWith(2))
  stream.enqueue(new Uint8Array([3]))
  stream.close()
  const blob = await pending
  expect(blob.type).toBe('image/png')
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  expect(report).toHaveBeenLastCalledWith(3)
})

it('propagates interrupted transfers without manufacturing completion', async () => {
  const response = new Response(new ReadableStream({ start(c) { c.error(new Error('interrupted')) } }))
  const report = vi.fn()
  await expect(readBlob(response, report)).rejects.toThrow('interrupted')
  expect(report).not.toHaveBeenCalled()
})
