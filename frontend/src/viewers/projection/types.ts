export const projections = ['equalEarth', 'plateCarree', 'mercator', 'orthographic'] as const
export type Kind = typeof projections[number]
export type View = { kind: Kind; lon: number; lat: number; grid: boolean }
export type Output = 'preview' | 'map' | 'grid'
export type Request =
  | { task: 'load'; file: File | null; limited: boolean }
  | { task: 'render'; id: number; view: View; output: Output; width: number }
export type Reply =
  | { task: 'source'; width: number; height: number }
  | { task: 'preview'; bitmap: ImageBitmap; id: number; height: number }
  | { task: 'progress'; percent: number }
  | { task: 'file'; blob: Blob; id: number }
  | { task: 'error'; message: 'decode' | 'size' | 'render' | 'unsupported' }
