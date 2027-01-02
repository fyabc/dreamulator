import { AdoptionError } from './adoptionError'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useBrowserBuild } from './browserBuildTask'
import { getProject, listProjects, projectsKey } from './projectStore'
import type { saveClimateCopy } from './browserClimateCopy'

type Trial = NonNullable<Parameters<typeof saveClimateCopy>[3]>

export function useTrialCopy<T>(world: string, planet: string, enabled: boolean, read: (value: T) => Promise<Trial>, parent: string | null = null) {
  const { t } = useTranslation('playground')
  const client = useQueryClient()
  const [target, setTarget] = useState<string>()
  const local = useQuery({ queryKey: projectsKey, queryFn: listProjects, enabled })
  const builtHere = enabled && local.data?.some(p => p.id === world && !p.published && (parent || p.builtPlanet === planet))
  const task = useBrowserBuild(state => state.task)
  const onError = (error: Error) => error instanceof AdoptionError ? client.invalidateQueries() : undefined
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
    onError,
    onSettled: () => setTarget(undefined),
  })
  const saveBranch = useMutation({
    mutationFn: async ({ value, name }: { value: T; name: string }) => {
      const { authorProject } = await import('./browserBranches')
      const { branchView } = await import('./branchFiles')
      const root = await authorProject(world)
      const source = await branchView(root, parent)
      const trial = await read(value)
      setTarget(world)
      const { saveClimateCopy } = await import('./browserClimateCopy')
      await saveClimateCopy(source, { id: world, name }, 0, trial, { root, name, parent })
      return name
    },
    onSuccess: () => client.invalidateQueries(),
    onError,
    onSettled: () => setTarget(undefined),
  })
  return { builtHere, saveBranch, copyTrial, copyTask: task?.job.world === target ? task : null }
}
