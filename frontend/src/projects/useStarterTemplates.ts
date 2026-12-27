import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { creationRules } from './worldCreation'

export function useStarterTemplates(enabled: boolean) {
  const [choice, select] = useState<string>()
  const query = useQuery({ queryKey: ['starter-templates'], queryFn: api.listTemplates, enabled })
  const options = query.data ?? []
  const selected = options.find(info => info.id === (choice ?? creationRules.defaultTemplate))
  return { options, selected, select, pending: query.isPending, retry: query.refetch }
}
