export interface StockGpuBatchCheck {
  buffer: GPUBuffer
  first?: number
  count: number
  rule?: 'unitInterval' | 'humidity' | 'zero'
  message: string
}

const groupSize = 64
const wordBytes = Uint32Array.BYTES_PER_ELEMENT

/** Check the same state planes as the host decoder while transferring only a failure mask. */
export function createStockGpuBatchValidation(device: GPUDevice, checks: readonly StockGpuBatchCheck[]) {
  const sources = [...new Set(checks.map(check => check.buffer))]
  const declarations = sources.map((_, binding) =>
    `@group(0) @binding(${binding}) var<storage, read> field${binding}: array<u32>;`)
  const tests = checks.map(({ buffer, first = 0, count, rule }, index) => {
    const value = `field${sources.indexOf(buffer)}[${first}u + i]`
    const extra = {
      finite: '',
      unitInterval: ' || !(value >= 0.0 && value <= 1.0)',
      humidity: ' || !(value >= 0.0 && value < 1.0)',
      zero: ' || value != 0.0',
    }[rule ?? 'finite']
    return `
  if (i < ${count}u) {
    let bits = ${value};
    let value = bitcast<f32>(bits);
    if ((bits & 0x7f800000u) == 0x7f800000u${extra}) {
      atomicOr(&failures, ${2 ** index}u);
    }
  }`
  })
  const module = device.createShaderModule({ label: 'stock batch validation', code: `
${declarations.join('\n')}
@group(0) @binding(${sources.length}) var<storage, read_write> failures: atomic<u32>;
@compute @workgroup_size(${groupSize})
fn validate(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
${tests.join('\n')}
}` })
  const pipeline = device.createComputePipeline({ label: 'stock batch validation', layout: 'auto',
    compute: { module, entryPoint: 'validate' } })
  const flags = device.createBuffer({ label: 'stock batch validation flags', size: wordBytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC })
  const readback = device.createBuffer({ label: 'stock batch validation readback', size: wordBytes,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
  const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
    entries: [...sources, flags].map((buffer, binding) => ({ binding, resource: { buffer } })) })
  const workgroups = Math.ceil(Math.max(...checks.map(check => check.count)) / groupSize)
  return {
    encode(encoder: GPUCommandEncoder) {
      encoder.clearBuffer(flags)
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, group)
      pass.dispatchWorkgroups(workgroups)
      pass.end()
      encoder.copyBufferToBuffer(flags, 0, readback, 0, wordBytes)
    },
    async read() {
      await readback.mapAsync(GPUMapMode.READ)
      try {
        const failures = new Uint32Array(readback.getMappedRange())[0]
        if (failures) {
          const first = checks.findIndex((_, index) => (failures & 2 ** index) !== 0)
          throw new RangeError(checks[first].message)
        }
      } finally {
        readback.unmap()
      }
    },
  }
}
