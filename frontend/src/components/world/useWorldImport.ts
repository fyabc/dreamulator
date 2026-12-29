import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import type { LocalProject } from '../../projects/elevationProject'
import { api } from '../../api/client'
import { projectsKey, restoreWorld, worldOverviewPath } from '../../projects/projectStore'
import { previewConflict, copyWorldBackup, type CopyIdentity, type ImportConflict } from '../../projects/worldImport'

export function useWorldImport(attachmentsFor?: string) {
  const { t } = useTranslation('worlds')
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [conflict, setConflict] = useState<ImportConflict | null>(null)
  const catalog = () => attachmentsFor ? [attachmentsFor]
    : queryClient.fetchQuery({ queryKey: ['worlds'], queryFn: api.listWorlds })
  const restore = useMutation({
    gcTime: 0,
    mutationFn: async (action: File | { folder: LocalProject } | { copy?: CopyIdentity }) => {
      if (action instanceof File || 'folder' in action) {
        const { readWorldBackup } = await import('../../projects/worldDataArchive')
        const backup = action instanceof File ? await readWorldBackup(action) : action.folder
        if (attachmentsFor && (!backup.published || backup.id !== attachmentsFor)) {
          throw new Error(t('worldData.restoreHereFailed'))
        }
        const preview = await previewConflict(backup, await catalog())
        if (preview) {
          setConflict(preview)
          return null
        }
        return restoreWorld(backup)
      }
      if (!conflict) throw new Error(t('worldData.importFailed'))
      if (conflict.incoming.published) return restoreWorld(conflict.incoming)
      if (!action.copy) throw new Error(t('worldData.importFailed'))
      const { id } = action.copy
      if (conflict.occupied.has(id) || (await catalog()).some(name => name.toLowerCase() === id)) {
        throw new DOMException('World ID already exists', 'ConstraintError')
      }
      return restoreWorld(await copyWorldBackup(conflict.incoming, action.copy))
    },
    onSuccess: async id => {
      if (!id) return
      setConflict(null)
      await queryClient.invalidateQueries({ queryKey: projectsKey })
      if (!attachmentsFor) navigate(worldOverviewPath(id))
    },
  })
  const cancel = () => {
    if (restore.isPending) return
    setConflict(null)
    restore.reset()
  }
  return { ...restore, conflict, cancel, isSuccess: Boolean(restore.data) }
}
