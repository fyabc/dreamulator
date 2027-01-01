/** Branch metadata shared by API and published world catalogs. */
export interface WorldBranch {
  name: string
  parent?: string | null
  fork_layer?: string | null
  description?: string
}

export const worldBranchesKey = (world: string) => ['branches', world] as const

export const isWorldBranchName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)

export interface HistoryEntry {
  id: string
  created: string
  chain: string[]
  bytes: number
  exclusive: number
  shared_with: string[]
}

export interface BranchHistory {
  revision: string
  stored: number
  available: number
  unused: number
  unused_files: number
  items: HistoryEntry[]
}

export type HistoryChange =
  | { action: 'pin'; branch: string | null }
  | { action: 'restore'; checkpoint: string; target: string }
  | { action: 'remove'; checkpoint: string }
  | { action: 'reclaim' }
