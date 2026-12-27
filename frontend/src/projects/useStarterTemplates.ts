import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { creationRules } from './worldCreation'

export function useStarterTemplates(enabled: boolean) {
  const [choice, select] = useState<string>()
  const [useMaterial, setMaterial] = useState(false)
  const query = useQuery({ queryKey: ['starter-templates'], queryFn: api.listTemplates, enabled })
  const options = query.data ?? []
  const selected = options.find(info => info.id === (choice ?? creationRules.defaultTemplate))
  const material = selected?.material_section != null && useMaterial
  return { options, selected, material, setMaterial, select(id: string) { select(id); setMaterial(false) }, pending: query.isPending, retry: query.refetch }
}
