import { sha256 } from './projectIO'

// Keep the proof inside the ordinary build profile so folders, branches and TAR use the same data.
export async function buildProof(files: Map<string, Blob>, world: Blob) {
  const outputs: Record<string, string> = {}
  for (const [path, file] of files) if (path !== 'build_profile.json') outputs[path] = await sha256(file)
  return { world: await sha256(world), outputs }
}
