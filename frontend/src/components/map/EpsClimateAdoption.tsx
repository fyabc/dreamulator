import { api } from '../../api/client'
import { epsTrialDefaults } from '../../eps/mapTrialParameters'
import type { EpsMapEnvironment } from '../../eps/mapSurface'
import type { OurEpsDemo } from '../../playground/useOurEpsDemo'
import { ClimateAdoption } from './ClimateAdoption'

export function EpsClimateAdoption({ world, planet, branch, trial, environment, onAdopted, onShow }: {
  world: string
  planet: string
  branch: string | null
  trial: OurEpsDemo
  environment?: EpsMapEnvironment | null
  onAdopted: () => void
  onShow?: () => void
}) {
  const year = trial.archiveYear
  const run = trial.runEnvironment && epsTrialDefaults(trial.runEnvironment)
  const defaults = environment && epsTrialDefaults(environment)
  return <ClimateAdoption world={world} branch={branch} year={year}
    available={year !== null && (trial.status === 'running' || trial.status === 'paused')}
    mixture={trial.runEnvironment?.forcing.dryComposition} worldMixture={environment?.forcing.dryComposition}
    parameters={run} baseline={defaults} onAdopted={onAdopted} onShow={onShow}
    save={async (newBranch, includeParameters) => {
      if (year === null) throw new Error('eps_window_changed')
      const archive = await trial.readClimateArchive(year)
      if (!archive) throw new Error('eps_window_changed')
      return api.adoptEpsClimate(world, planet, branch, archive, newBranch, includeParameters)
    }} />
}
