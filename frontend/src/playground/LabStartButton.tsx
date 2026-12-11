import type { ComponentPropsWithoutRef } from 'react'
import { useTranslation } from 'react-i18next'

export function LabStartButton({ label, ...props }: Pick<ComponentPropsWithoutRef<'button'>, 'type' | 'disabled' | 'onClick' | 'title'> & {
  label?: string
  'data-tutorial-anchor'?: string
}) {
  const { t } = useTranslation('playground')
  return <button type="button" {...props}
    className="atlas-tool-button min-h-9 min-w-[4.5rem] border-neon-cyan/55 bg-neon-cyan/15 text-xs font-semibold text-neon-cyan disabled:cursor-not-allowed disabled:!border-space-border disabled:!bg-space-surface disabled:!text-gray-500">
    {label ?? t('workspace.start')}
  </button>
}
