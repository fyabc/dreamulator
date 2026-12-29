import { useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { storageIssue } from '../../projects/projectStore'
import { BackupIntegrityError } from '../../projects/worldDataIntegrity'
import AtlasIcon from '../AtlasIcon'
import WorldImportDialog from './WorldImportDialog'
import { useWorldImport } from './useWorldImport'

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

export function BackupErrorMessage({ error, children }: { error: unknown; children: ReactNode }) {
  const { t } = useTranslation('worlds')
  const issue = storageIssue(error)
  if (issue) return <>{t(issue)}</>
  if (!(error instanceof BackupIntegrityError)) return <>{children}</>
  const path = error.path.split('/').pop() ?? error.path
  const labels: Record<string, string> = {
    'settlements.json': t('worldData.fileSettlements'), 'roads.json': t('worldData.fileRoads'),
    'shipping.json': t('worldData.fileShipping'), 'districts.json': t('worldData.fileDistricts'),
    'checksums.json': t('worldData.fileIndex'), 'creation.tar.gz': t('worldData.fileInputs'),
    'build.json': t('worldData.fileBuild'), 'world-data.json': t('worldData.fileManifest'),
  }
  const file = Object.prototype.hasOwnProperty.call(labels, path) ? labels[path] : error.path
  return <>{t(`worldData.integrity.${error.reason}`, { file })}</>
}

export function WorldImportStatus({ restore }: { restore: ImportState }) {
  const { t } = useTranslation('worlds')
  if (restore.conflict) return <WorldImportDialog restore={restore} conflict={restore.conflict} />
  if (restore.isPending) return <p role="status" className="mb-3 text-sm text-space-muted">{t('worldData.checking')}</p>
  if (restore.error) return <p role="alert" className="mb-4 break-words rounded-lg border border-red-400/30 bg-red-400/5 px-4 py-3 text-sm leading-relaxed text-space-error">
    <BackupErrorMessage error={restore.error}>{restore.error.name === 'ConstraintError' ? t('importPreview.taken')
      : restore.error.message === t('worldData.restoreHereFailed') ? t('worldData.restoreHereFailed') : t('worldData.importFailed')}</BackupErrorMessage>
  </p>
  return null
}

export function MissingWorld({ world }: { world: string }) {
  const { t } = useTranslation('worlds')
  const restore = useWorldImport()
  return <>
    <h2 className="text-lg font-semibold">{t('link.missingWorld', { world })}</h2>
    <p className="text-sm leading-relaxed text-gray-300">{t('link.recover')}</p>
    <WorldImportButton restore={restore} />
    <WorldImportStatus restore={restore} />
  </>
}
