/** Branch metadata shared by API and published world catalogs. */
export interface WorldBranch {
  name: string
  parent?: string | null
  fork_layer?: string | null
  description?: string
}

export const worldBranchesKey = (world: string) => ['branches', world] as const

export const isWorldBranchName = (name: string) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)
