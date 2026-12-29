import { lazy, Suspense, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { SourceField } from './parameterYaml'

const Editor = lazy(() => import('./ParameterSourceDialog'))

export interface SourceProps {
  group: string
  source: string
  fields: SourceField[]
  revision: string | null
  locked: boolean
  impact: string
  apply: (changes: Record<string, number>) => void
}

export function ParameterSource(props: SourceProps) {
  const { t } = useTranslation('worlds')
  const [open, setOpen] = useState(false)
  const editable = props.fields.some(field => field.editable)
  return <details className="min-w-0 max-w-full text-sm open:basis-full">
    <summary aria-label={t('parameters.detailsFor', { group: props.group })}
      className="w-fit cursor-pointer rounded py-2 text-[13px] text-neon-cyan">
      {t('parameters.details')}
    </summary>
    <p className="max-w-prose pb-1 leading-relaxed text-gray-300">
      {t('parameters.source')}{' '}<code className="break-all text-xs text-gray-200">{props.source}</code>
    </p>
    {props.fields.length > 0 && <button type="button" className="atlas-tool-button mt-1 px-3" aria-haspopup="dialog"
      onClick={() => setOpen(true)}>{t(editable ? 'parameters.yaml.edit' : 'parameters.yaml.view')}</button>}
    {open && <Suspense fallback={<p role="status">{t('status.loading')}</p>}>
      <Editor {...props} close={() => setOpen(false)} />
    </Suspense>}
  </details>
}
