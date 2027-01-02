import { CopyFailure } from '../world/AdoptionNotice'
import TrialBranch from '../../components/world/TrialBranch'
import { api } from '../../api/client'
import { isStaticMode } from '../../api/mode'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { useTrialCopy } from '../../projects/useTrialCopy'
import { worldOverviewPath } from '../../projects/worldRoutes'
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
  const { t } = useTranslation('playground')
  const { builtHere, copyTask, copyTrial, saveBranch } = useTrialCopy(world, planet, isStaticMode(),
    async (selected: number) => {
      const archive = await trial.readClimateArchive(selected)
      if (!archive) throw new Error('eps_window_changed')
      return { planet, archive }
    }, branch)
  const available = year !== null && (trial.status === 'running' || trial.status === 'paused')
  if (builtHere) return <div className="space-y-1.5 text-xs">
    <div className="flex flex-wrap gap-2">
      {onShow && <button type="button" className="atlas-tool-button atlas-lab-button"
        onClick={onShow}>{t('epsPreview.runBar.show')}</button>}
      {year !== null && <TrialBranch world={world} value={year} mutation={saveBranch}
        disabled={!available || copyTrial.isPending || saveBranch.isPending} />}
      {!branch && <button type="button" className="atlas-tool-button atlas-lab-button" disabled={!available || copyTrial.isPending || saveBranch.isPending}
        onClick={() => { if (available) copyTrial.mutate(year) }}>
        {t(copyTrial.isPending ? 'climateAdoption.saving' : 'ebm.browser.copy')}
      </button>}
      {copyTask?.cancel && <button type="button" onClick={copyTask.cancel}>{t('ebm.browser.cancel')}</button>}
    </div>
    {(!branch || !available) && <p>{t(available ? 'climateAdoption.epsCopy' : 'climateAdoption.firstYear')}</p>}
    {copyTrial.data && <Link className="text-neon-cyan underline" to={worldOverviewPath(copyTrial.data)}>
      {t('ebm.browser.openCopy')}
    </Link>}
    {copyTrial.error && <CopyFailure error={copyTrial.error} />}
  </div>
  const run = trial.runEnvironment && epsTrialDefaults(trial.runEnvironment)
  const defaults = environment && epsTrialDefaults(environment)
  return <ClimateAdoption world={world} branch={branch} year={year}
    available={available}
    mixture={trial.runEnvironment?.forcing.dryComposition} worldMixture={environment?.forcing.dryComposition}
    parameters={run} baseline={defaults} onAdopted={onAdopted} onShow={onShow}
    save={async (newBranch, includeParameters) => {
      if (year === null) throw new Error('eps_window_changed')
      const archive = await trial.readClimateArchive(year)
      if (!archive) throw new Error('eps_window_changed')
      return api.adoptEpsClimate(world, planet, branch, archive, newBranch, includeParameters)
    }} />
}
