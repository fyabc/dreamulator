import { describe, expect, it, vi } from 'vitest'
import { createTerrainPipelineCache } from './terrainPipelineCache'

const firstShader = '@compute @workgroup_size(1) fn main() {}'
const secondShader = '@compute @workgroup_size(2) fn main() {}'

function deviceWithPipelines() {
  const compiled = {} as GPUComputePipeline
  const synchronous = {} as GPUComputePipeline
  const createShaderModule = vi.fn(() => ({} as GPUShaderModule))
  const createComputePipeline = vi.fn(() => synchronous)
  const createComputePipelineAsync = vi.fn(async () => compiled)
  const device = {
    features: new Set(['shader-f16']),
    createShaderModule, createComputePipeline, createComputePipelineAsync,
  } as unknown as GPUDevice
  return { device, compiled, synchronous, createShaderModule, createComputePipeline, createComputePipelineAsync }
}

describe('terrain WebGPU pipeline preparation', () => {
  it('reuses an exact match and restores the device methods after a stage', async () => {
    const { device, compiled, synchronous, createShaderModule, createComputePipeline, createComputePipelineAsync } =
      deviceWithPipelines()
    const withPipelines = createTerrainPipelineCache()
    const signal = new AbortController().signal
    const report = vi.fn()
    const run = async () => {
      const module = device.createShaderModule({ code: 'enable f16;\n\n' + firstShader })
      const compute = { module, entryPoint: 'main' }
      expect(device.createComputePipeline({ layout: 'auto', compute })).toBe(compiled)
      expect(device.createComputePipeline({ layout: 'auto', compute: { ...compute, constants: { size: 1 } } })).toBe(synchronous)
      const other = device.createShaderModule({ code: 'enable f16;\n' + secondShader })
      expect(device.createComputePipeline({ layout: 'auto', compute: { ...compute, module: other } })).toBe(synchronous)
      const missingDirective = device.createShaderModule({ code: firstShader })
      expect(device.createComputePipeline({ layout: 'auto', compute: { ...compute, module: missingDirective } })).toBe(synchronous)
    }
    await withPipelines(device, [firstShader], signal, report, run)
    expect(report.mock.calls).toEqual([[0, 1], [1, 1]])
    expect(createComputePipeline).toHaveBeenCalledTimes(3)
    expect(device.createShaderModule).toBe(createShaderModule)
    expect(device.createComputePipeline).toBe(createComputePipeline)
    await withPipelines(device, [firstShader], signal, report, async () => undefined)
    expect(createComputePipelineAsync).toHaveBeenCalledOnce()
    const anotherDevice = deviceWithPipelines()
    await withPipelines(anotherDevice.device, [firstShader], signal, report, async () => undefined)
    expect(anotherDevice.createComputePipelineAsync).toHaveBeenCalledOnce()
  })

  it('stops after a cancelled compilation and restores hooks when inference throws', async () => {
    const { device, compiled, createShaderModule, createComputePipeline, createComputePipelineAsync } =
      deviceWithPipelines()
    const controller = new AbortController()
    createComputePipelineAsync.mockImplementationOnce(async () => {
      controller.abort()
      return compiled
    })
    const withPipelines = createTerrainPipelineCache()
    const run = vi.fn()
    await expect(withPipelines(device, [firstShader, secondShader], controller.signal, vi.fn(), run))
      .rejects.toBe(controller.signal.reason)
    expect(createComputePipelineAsync).toHaveBeenCalledOnce()
    expect(run).not.toHaveBeenCalled()
    const failure = new Error('inference failed')
    await expect(withPipelines(device, [firstShader], new AbortController().signal, vi.fn(), async () => {
      throw failure
    })).rejects.toBe(failure)
    expect(device.createShaderModule).toBe(createShaderModule)
    expect(device.createComputePipeline).toBe(createComputePipeline)
  })
})
