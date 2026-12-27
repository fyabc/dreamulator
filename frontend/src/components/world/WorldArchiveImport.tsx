import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'
import type { useWorldImport } from './useWorldImport'

type ImportState = ReturnType<typeof useWorldImport>

export function WorldImportButton({ restore, disabled = false }: { restore: ImportState; disabled?: boolean }) {
  const { t } = useTranslation('worlds')
  const importInput = useRef<HTMLInputElement>(null)
  return <>
    <button type="button" title={t('worldData.import')} className="atlas-tool-button" disabled={disabled || restore.isPending}
      onClick={() => importInput.current?.click()}>
      <AtlasIcon name="import" className="size-[18px]" />
      {t('worldData.import')}
    </button>
    <input ref={importInput} type="file" hidden accept=".tar,.gz,.dreamulator" onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file && !disabled && !restore.isPending) restore.mutate(file)
    }} />
  </>
}

export function WorldImportStatus({ restore }: { restore: ImportState }) {
  const { t } = useTranslation('worlds')
  if (restore.isPending) return <p role="status">{t('worldData.saving')}</p>
  if (restore.error) return <p role="alert" className="break-words text-sm text-space-error">
    {t('worldData.importFailed')} {restore.error.message}
  </p>
  return null
}
