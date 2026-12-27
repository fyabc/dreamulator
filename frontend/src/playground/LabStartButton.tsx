import type { ComponentPropsWithoutRef } from 'react'
import { useTranslation } from 'react-i18next'

export function LabStartButton({ label, ...props }: Pick<ComponentPropsWithoutRef<'button'>, 'type' | 'disabled' | 'onClick' | 'title'> & {
  label?: string
  'data-tutorial-anchor'?: string
}) {
  const { t } = useTranslation('playground')
  return <button type="button" {...props}
    className="atlas-primary atlas-lab-button min-w-16 disabled:bg-space-surface disabled:text-space-muted">
    {label ?? t('workspace.start')}
  </button>
}
