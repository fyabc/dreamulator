import manifestUrl from './terrain-shaders-90m.json?url'
import { terrainModelHash } from './terrainModelSource'
import type { LatentBatchSize } from './terrainBatch'

type PipelineStage = 'coarse' | 'decoder' | `base-${LatentBatchSize}`
type PipelineManifest = {
  modelManifest: string
  runtime: string
  stages: Record<PipelineStage, number[]>
  shaders: string[]
}

export async function loadTerrainPipelineManifest(hash: string, runtime: string | undefined, signal: AbortSignal) {
  if (hash !== terrainModelHash) return
  try {
    const response = await fetch(manifestUrl, { signal })
    if (!response.ok) throw new Error(`Terrain shader manifest HTTP ${response.status}`)
    const manifest = await response.json() as PipelineManifest
    signal.throwIfAborted()
    if (manifest?.modelManifest === hash && manifest.runtime === runtime &&
        Array.isArray(manifest.shaders) && manifest.stages) return manifest
  } catch (error) {
    signal.throwIfAborted()
    console.warn('Unable to load the terrain shader manifest', error)
  }
}

function restoreMethod(device: GPUDevice, key: 'createShaderModule' | 'createComputePipeline', original?: PropertyDescriptor) {
  if (original) Object.defineProperty(device, key, original)
  else Reflect.deleteProperty(device, key)
}

export function createTerrainPipelineCache() {
  const byDevice = new WeakMap<GPUDevice, Map<string, GPUComputePipeline>>()
  return async function runWithPipelines<T>(
    device: GPUDevice, sources: readonly string[], signal: AbortSignal,
    report: (done: number, total: number) => void, run: () => Promise<T>,
  ): Promise<T> {
    const originalModuleMethod = Object.getOwnPropertyDescriptor(device, 'createShaderModule')
    const originalPipelineMethod = Object.getOwnPropertyDescriptor(device, 'createComputePipeline')
    if (typeof device.createComputePipelineAsync !== 'function' || !sources.length || !Object.isExtensible(device) ||
        originalModuleMethod?.configurable === false || originalPipelineMethod?.configurable === false) return run()

    let pipelines = byDevice.get(device)
    if (!pipelines) {
      pipelines = new Map()
      byDevice.set(device, pipelines)
    }
    // ONNX Runtime Web 1.31.1 emits these directives in this order.
    const directives = [
      device.features.has('shader-f16') && 'enable f16;',
      device.features.has('subgroups') && 'enable subgroups;',
    ].filter(Boolean)
    const prefix = directives.join('\n') + '\n'
    report(0, sources.length)
    for (const [index, source] of sources.entries()) {
      signal.throwIfAborted()
      if (!pipelines.has(source)) {
        try {
          const module = device.createShaderModule({ code: prefix + source })
          const pipeline = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } })
          pipelines.set(source, pipeline)
        } catch (error) {
          if (typeof GPUPipelineError === 'undefined' || !(error instanceof GPUPipelineError) ||
              error.reason !== 'validation') throw error
          // A captured kernel variant can exceed this adapter's limits.
        }
      }
      signal.throwIfAborted()
      report(index + 1, sources.length)
    }

    const modules = new WeakMap<GPUShaderModule, GPUComputePipeline>()
    const createModule = device.createShaderModule.bind(device)
    const createPipeline = device.createComputePipeline.bind(device)
    try {
      Object.defineProperty(device, 'createShaderModule', { configurable: true, value: (descriptor: GPUShaderModuleDescriptor) => {
        const module = createModule(descriptor)
        if (descriptor.code.startsWith(prefix) && descriptor.compilationHints === undefined) {
          const pipeline = pipelines.get(descriptor.code.slice(prefix.length).trimStart())
          if (pipeline) modules.set(module, pipeline)
        }
        return module
      } })
      Object.defineProperty(device, 'createComputePipeline', { configurable: true, value: (descriptor: GPUComputePipelineDescriptor) => {
        if (descriptor.layout === 'auto' && descriptor.compute.entryPoint === 'main' &&
            !Object.keys(descriptor.compute.constants ?? {}).length) {
          const pipeline = modules.get(descriptor.compute.module)
          if (pipeline) return pipeline
        }
        return createPipeline(descriptor)
      } })
      return await run()
    } finally {
      restoreMethod(device, 'createShaderModule', originalModuleMethod)
      restoreMethod(device, 'createComputePipeline', originalPipelineMethod)
    }
  }
}
