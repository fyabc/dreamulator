import { useIsMutating, useMutation } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { busy, useBrowserBuild } from '../../projects/browserBuildTask'
import type { LocalProject } from '../../projects/elevationProject'
import { downloadWorldBackup } from '../../projects/worldDataArchive'
import { tutorialMilestone, useWorkflowTutorial } from '../../tutorial/tutorialProgress'
import AtlasIcon from '../AtlasIcon'
import { BackupErrorMessage } from './WorldArchiveImport'

function backupScope(project: LocalProject) {
  if (project.published) return 'worldData.publishedBackupHelp'
  if (!project.creationSnapshot) return 'worldData.regionalBackupHelp'
  return project.build ? 'browserBuild.backupScope' : 'worldData.inputsOnly'
}

export function BrowserBackupScope({ project }: { project: LocalProject }) {
  const { t } = useTranslation('worlds')
  return <p>{t(backupScope(project))}</p>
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
      title={t(building ? 'build.snapshotAfterBuild' : backupScope(project))}>
      <AtlasIcon name="download" className="size-4" />
      {t(packing ? 'worldData.packing' : project.published ? 'worldData.attachmentsBackup'
        : retry ? 'build.retryBackup' : 'build.downloadSnapshot')}
    </button>
    {backup.isError && <p role="alert" className="text-sm text-red-300">
      <BackupErrorMessage error={backup.error}>{t('worldData.exportFailed')}</BackupErrorMessage>
    </p>}
  </>
}
