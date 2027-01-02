import { AdoptionError } from '../../projects/adoptionError'
import { AdoptionNotice } from './AdoptionNotice'
import { editFailure } from '../../projects/editFailure'
import { useState } from 'react'
import type { UseMutationResult } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import { branchName } from '../../projects/branchFiles'
import { worldOverviewPath } from '../../projects/worldRoutes'

export function BranchFailure({ error }: { error: Error }) {
  const { t } = useTranslation('worlds')
  if (error instanceof AdoptionError) return <span role="alert"><AdoptionNotice {...error} /></span>
  const reason = error.name === 'QuotaExceededError' || /capacity/i.test(error.message) ? t('localBranch.capacity')
    : error.name === 'ConstraintError' || error.message === 'branch_exists' ? t('localBranch.conflict')
      : error.message === 'dependent' ? t('localBranch.dependent')
        : error.message === 'protected' ? t('localBranch.protected')
          : editFailure(error) === 'conflict' ? t('localBranch.changed')
            : editFailure(error) === 'busy' ? t('localBranch.busy') : error.message
  return <span className="text-amber-200" role="alert">{t('localBranch.failed')} {reason}</span>
}

export default function TrialBranch<T>({ world, value, disabled, mutation }: {
  world: string; value: T; disabled: boolean
  mutation: UseMutationResult<string, Error, { value: T; name: string }>
}) {
  const { t } = useTranslation('worlds')
  const [name, setName] = useState('')
  const current = mutation.variables?.value === value
  return <div className="flex flex-wrap items-center gap-2 text-xs">
    <input className="w-32 rounded border border-space-border bg-space-bg px-2 py-1.5"
      value={name} maxLength={64} placeholder={t('localBranch.name')} aria-label={t('localBranch.name')}
      onChange={e => setName(e.target.value)} disabled={disabled} />
    <button type="button" className="atlas-tool-button" disabled={disabled || !branchName(name)}
      onClick={() => mutation.mutate({ value, name })}>
      {t(mutation.isPending ? 'localBranch.saving' : 'localBranch.adopt')}
    </button>
    {name && !branchName(name) && <span>{t('common:context.branchNameHelp')}</span>}
    {current && mutation.data && <Link className="text-neon-cyan underline"
      to={worldOverviewPath(world) + '?' + new URLSearchParams({ branch: mutation.data })}>
      {t('localBranch.open', { name: mutation.data })}</Link>}
    {current && mutation.error && <BranchFailure error={mutation.error} />}
  </div>
}
