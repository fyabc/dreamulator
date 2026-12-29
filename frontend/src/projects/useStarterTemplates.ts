import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { creationRules, type PlateAlgorithm } from './worldCreation'

export function useStarterTemplates(enabled: boolean) {
  const [choice, select] = useState<string>()
  const [override, setAlgorithm] = useState<PlateAlgorithm>()
  const query = useQuery({ queryKey: ['starter-templates'], queryFn: api.listTemplates, enabled })
  const options = query.data ?? []
  const selected = options.find(info => info.id === (choice ?? creationRules.defaultTemplate))
  const algorithm = selected?.material_section == null ? undefined
    : override ?? (selected.plate_algorithm === 'material' ? 'material' : 'cortial2019')
  return { options, selected, algorithm, setAlgorithm, select(id: string) { select(id); setAlgorithm(undefined) }, pending: query.isPending, retry: query.refetch }
}
