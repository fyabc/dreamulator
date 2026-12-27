import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { api } from '../../api/client'
import { projectsKey, restoreWorld, worldOverviewPath } from '../../projects/projectStore'

export function useWorldImport() {
  const { t } = useTranslation('worlds')
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  return useMutation({ mutationFn: async (file: File) => {
    const magic = new Uint8Array(await file.slice(0, 2).arrayBuffer())
    if (magic[0] === 31 && magic[1] === 139) return (await api.restoreBrowserCreation(file)).id
    const { readWorldBackup } = await import('../../projects/worldDataArchive')
    const backup = await readWorldBackup(file)
    const published = backup.published ? [] : await queryClient.fetchQuery({ queryKey: ['worlds'], queryFn: api.listWorlds })
    if (published.some(id => id.toLowerCase() === backup.id.toLowerCase())) {
      throw new Error(t('worldData.collision'))
    }
    return restoreWorld(backup)
  }, onSuccess: async id => {
    await queryClient.invalidateQueries({ queryKey: projectsKey })
    navigate(worldOverviewPath(id))
  } })
}
