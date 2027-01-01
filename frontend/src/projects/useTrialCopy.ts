import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useBrowserBuild } from './browserBuildTask'
import { getProject, listProjects, projectsKey } from './projectStore'
import type { saveClimateCopy } from './browserClimateCopy'

type Trial = NonNullable<Parameters<typeof saveClimateCopy>[3]>

export function useTrialCopy<T>(world: string, planet: string, enabled: boolean, read: (value: T) => Promise<Trial>) {
  const { t } = useTranslation('playground')
  const client = useQueryClient()
  const [target, setTarget] = useState<string>()
  const local = useQuery({ queryKey: projectsKey, queryFn: listProjects, enabled })
  const builtHere = enabled && local.data?.some(p => p.id === world && !p.published && p.builtPlanet === planet)
  const task = useBrowserBuild(state => state.task)
  const copyTrial = useMutation({
    mutationFn: async (value: T) => {
      const source = await getProject(world)
      if (!source?.creationSnapshot || !source.build) throw new Error('trial_source_changed')
      const trial = await read(value)
      const { saveClimateCopy, climateCopyEstimate } = await import('./browserClimateCopy')
      const { suggestCopy } = await import('./worldImport')
      const occupied = new Set((await listProjects()).map(project => project.id.toLowerCase()))
      const identity = suggestCopy(source, occupied, t('ebm.browser.copySuffix'))
      setTarget(identity.id)
      const estimate = climateCopyEstimate(source, source.creationSnapshot.size)
      return saveClimateCopy(source, identity, estimate, trial)
    },
    onSuccess: () => client.invalidateQueries({ queryKey: projectsKey }),
    onSettled: () => setTarget(undefined),
  })
  return { builtHere, copyTrial, copyTask: task?.job.world === target ? task : null }
}
