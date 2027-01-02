export class AdoptionError extends Error {
  readonly cause: unknown
  readonly world: string
  readonly branch: string | null

  constructor(world: string, branch: string | null, cause: unknown) {
    super('climate_downstream_failed')
    this.cause = cause
    this.world = world
    this.branch = branch
  }
}
