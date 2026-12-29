import { useState } from 'react'
import { useIsMutating, useMutation } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { busy, useBrowserBuild } from '../../projects/browserBuildTask'
import type { LocalProject } from '../../projects/elevationProject'
import { downloadWorldBackup, worldBackupName } from '../../projects/worldDataArchive'
import { isCreationWorldId } from '../../projects/worldCreation'
import { tutorialMilestone, useWorkflowTutorial } from '../../tutorial/tutorialProgress'
import AtlasIcon from '../AtlasIcon'
import { BackupErrorMessage } from './WorldArchiveImport'

function backupScope(project: LocalProject) {
  if (project.published) return 'worldData.publishedBackupHelp'
  if (!project.creationSnapshot) return 'worldData.regionalBackupHelp'
  return project.build ? 'browserBuild.backupScope' : 'worldData.inputsOnly'
}

function LocalCommand({ command }: { command: string }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'worldData' })
  const [status, setStatus] = useState<'copyCommand' | 'copied' | 'manualCopy'>('copyCommand')
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setStatus('copied')
    } catch {
      setStatus('manualCopy')
    }
  }
  return <div className="flex items-start gap-2 rounded-md bg-space-bg p-2">
    <code dir="ltr" className="min-w-0 flex-1 select-all text-xs leading-5 text-gray-100 [overflow-wrap:anywhere]">
      {command.split(' ').map((word, index) => <span key={index}>{index > 0 && ' '}
        <span className="inline-block max-w-full align-top">{word}</span></span>)}
    </code>
    <button type="button" className="grid shrink-0 rounded px-1 text-xs leading-5 text-neon-cyan hover:bg-white/10"
      onClick={copy} onBlur={() => setStatus('copyCommand')} aria-live="polite">
      {/* Reserve the widest label so losing focus cannot move a download button mid-click. */}
      <span className="invisible col-start-1 row-start-1" aria-hidden>{t('manualCopy')}</span>
      <span className="col-start-1 row-start-1">{t(status)}</span>
    </button>
  </div>
}

function BrowserRestoreGuide({ project }: { project: LocalProject }) {
  const { t } = useTranslation('worlds', { keyPrefix: 'worldData' })
  if (project.published || !project.creationSnapshot || !isCreationWorldId(project.id)) {
    return <p>{t('attachmentsRestore')}</p>
  }
  return <>
    <p>{t('browserRestore')}</p>
    <details className="pt-1">
      <summary className="cursor-pointer text-neon-cyan">{t('cliTitle')}</summary>
      <div className="mt-2 space-y-2">
        <p>{t('cliRestore')}</p>
        <LocalCommand command={`dreamulator snapshot restore "./${worldBackupName(project.id)}" --data-dir "./restored-worlds"`} />
        <p>{t('cliBuild')}</p>
        <LocalCommand command={`dreamulator build ${project.id} --data-dir "./restored-worlds"`} />
      </div>
    </details>
  </>
}

export function BrowserBackupScope({ project }: { project: LocalProject }) {
  const { t } = useTranslation('worlds')
  return <>
    <p>{t(backupScope(project))}</p>
    <BrowserRestoreGuide project={project} />
  </>
}

export default function BrowserBackupButton({ project, disabled, dataPage }: {
  project: LocalProject; disabled?: boolean; dataPage?: boolean
}) {
  const { t } = useTranslation('worlds')
  const building = useBrowserBuild(({ task }) => task?.job.world === project.id && busy(task))
  const retry = useWorkflowTutorial(({ progress }) => progress?.world === project.id &&
    progress.step === 'backup' && progress.backup === 'requested' && progress.buildId === project.build?.savedAt)
  const mutationKey = ['world-backup', project.id]
  const packing = useIsMutating({ mutationKey }) > 0
  const backup = useMutation({
    mutationKey,
    mutationFn: () => downloadWorldBackup(project),
    gcTime: 0,
    onSuccess: () => {
      if (project.build) tutorialMilestone({ type: 'backupRequested', world: project.id, buildId: project.build.savedAt })
    },
  })
  return <>
    <button type="button" className="atlas-tool-button gap-2" onClick={() => backup.mutate()}
      disabled={disabled || building || packing}
      data-tutorial-anchor={dataPage && project.creationSnapshot ? 'browserBackup' : undefined}
      title={building ? t('build.snapshotAfterBuild') : [
        t(backupScope(project)), project.creationSnapshot && !project.published && t('worldData.cliHint'),
      ].filter(Boolean).join('\n')}>
      <AtlasIcon name="download" className="size-4" />
      {t(packing ? 'worldData.packing' : project.published ? 'worldData.attachmentsBackup'
        : retry ? 'build.retryBackup' : 'build.downloadSnapshot')}
    </button>
    {backup.isError && <p role="alert" className="text-sm text-red-300">
      <BackupErrorMessage error={backup.error}>{t('worldData.exportFailed')}</BackupErrorMessage>
    </p>}
  </>
}
