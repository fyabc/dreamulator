/**
 * Voxel chunk mesher worker: decodes VXC1 bytes and builds culled-face geometry
 * off the main thread (regionElevation.worker pattern — every reply echoes the
 * request's requestId, buffers cross as Transferables).
 */

import { decodeChunk, encodeChunk, FLAG_CLIMATE, FLAG_VEGETATION } from '../voxel-core/voxelFormat.ts'
import { chunkFields } from '../voxel-core/voxelFields.ts'
import { meshChunk, type MeshBuffers } from '../viewers/voxel/voxelMesher.ts'

export interface VoxelMeshRequest {
  kind: 'mesh'
  requestId: number
  /** VXC1 chunk bytes (already gunzipped). */
  chunk: ArrayBuffer
  cx: number
  cz: number
  lod: number
  vScale: number
  hScaleM: number
  seaLevelY: number
  blocksX: number
  blocksZ: number
}

export interface VoxelMeshReply {
  kind: 'meshed'
  requestId: number
  cx: number
  cz: number
  lod: number
  solid: MeshBuffers
  water: MeshBuffers
  plants: MeshBuffers
  surfY: Int16Array
  waterTop: Int16Array
  yMin: number
  yMax: number
}

export interface VoxelMeshError {
  kind: 'error'
  requestId: number
}

/** Browser-engine init: hold the window rasters so chunk requests stay small. */
export interface VoxelLocalInit {
  kind: 'initLocal'
  requestId: number
  elev: Float32Array
  scalars: Record<string, number | null>
  blocksX: number
  blocksZ: number
  halo: number
  seed: number
  trees: boolean
  climateDriven: boolean
}

/** Browser-engine chunk: voxelise one chunk from the held window, return VXC1. */
export interface VoxelLocalChunk {
  kind: 'localChunk'
  requestId: number
  cx: number
  cz: number
  lod: number
}

export interface VoxelLocalChunkReply {
  kind: 'localChunk'
  requestId: number
  bytes: ArrayBuffer
}

export type VoxelWorkerReply = VoxelMeshReply | VoxelMeshError | VoxelLocalChunkReply
export type VoxelWorkerRequest = VoxelMeshRequest | VoxelLocalInit | VoxelLocalChunk

let local: {
  elev: Float32Array
  scalars: Record<string, number | null>
  blocksX: number
  blocksZ: number
  halo: number
  seed: number
  trees: boolean
  climateDriven: boolean
} | null = null

const SIDE = 16

/** Halo patch with stride sampling and edge clamping (mirror of voxel_numpy._halo_patch). */
function haloPatch(arr: Float32Array, width: number, height: number, cx: number, cz: number, halo: number, stride: number): Float32Array {
  const ps = SIDE + 2 * halo
  const ox = cx * SIDE - halo
  const oz = cz * SIDE - halo
  const out = new Float32Array(ps * ps)
  for (let z = 0; z < ps; z++) {
    const row = Math.max(0, Math.min(height - 1, (oz + z) * stride))
    for (let x = 0; x < ps; x++) {
      const col = Math.max(0, Math.min(width - 1, (ox + x) * stride))
      out[z * ps + x] = arr[row * width + col]
    }
  }
  return out
}

function transferOf(buffers: MeshBuffers): Transferable[] {
  return [buffers.positions.buffer, buffers.normals.buffer, buffers.colors.buffer, buffers.uvs.buffer]
}

self.onmessage = ({ data }: MessageEvent<VoxelWorkerRequest>) => {
  const { requestId } = data
  if (data.kind === 'initLocal') {
    local = {
      elev: data.elev, scalars: data.scalars, blocksX: data.blocksX, blocksZ: data.blocksZ,
      halo: data.halo, seed: data.seed, trees: data.trees, climateDriven: data.climateDriven,
    }
    self.postMessage({ kind: 'localChunk', requestId, bytes: new ArrayBuffer(0) } satisfies VoxelLocalChunkReply)
    return
  }
  if (data.kind === 'localChunk') {
    try {
      if (!local) throw new Error('local window not initialised')
      const { cx, cz, lod } = data
      const stride = 2 ** lod
      const patch = haloPatch(local.elev, local.blocksX, local.blocksZ, cx, cz, local.halo, stride)
      const fields = chunkFields({
        elevPatch: patch, scalars: local.scalars as never, cx, cz, seed: local.seed,
        halo: local.halo, riverOnset: 1, trees: local.trees,
        tempPatch: null, precipPatch: null, hydrologyPatch: null,
      })
      const flags = (local.climateDriven ? FLAG_CLIMATE : 0) | (local.trees ? FLAG_VEGETATION : 0)
      const bytes = encodeChunk(fields, cx, cz, lod, flags).buffer as ArrayBuffer
      self.postMessage({ kind: 'localChunk', requestId, bytes } satisfies VoxelLocalChunkReply, { transfer: [bytes] })
    } catch (error) {
      console.error('[voxelChunk.worker local]', error)
      self.postMessage({ kind: 'error', requestId } satisfies VoxelMeshError)
    }
    return
  }
  const { cx, cz, lod } = data
  try {
    const chunk = decodeChunk(new Uint8Array(data.chunk))
    const mesh = meshChunk({
      chunk, cx, cz, lod,
      vScale: data.vScale, hScaleM: data.hScaleM, seaLevelY: data.seaLevelY,
      blocksX: data.blocksX, blocksZ: data.blocksZ,
    })
    const reply: VoxelMeshReply = { kind: 'meshed', requestId, cx, cz, lod, ...mesh }
    self.postMessage(reply, {
      transfer: [
        ...transferOf(mesh.solid), ...transferOf(mesh.water), ...transferOf(mesh.plants),
        mesh.surfY.buffer, mesh.waterTop.buffer,
      ],
    })
  } catch (error) {
    console.error('[voxelChunk.worker]', error)
    self.postMessage({ kind: 'error', requestId } satisfies VoxelMeshError)
  }
}
