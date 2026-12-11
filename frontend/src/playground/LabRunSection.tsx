import { useId, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

/** Keep the controls and run state together at the top of each trial. */
export function LabRunSection({ children }: { children: ReactNode }) {
  const { t } = useTranslation('playground')
  const titleId = useId()
  return <section aria-labelledby={titleId} className="space-y-2 border-t border-space-border pt-2.5">
    <h3 id={titleId} className="text-xs font-semibold text-gray-100">{t('workspace.run')}</h3>
    {children}
  </section>
}
