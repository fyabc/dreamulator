import { useState } from 'react'
import { useSearchParams } from 'react-router-dom'

/** A link from World data opens the normal map tools, never starts a download. */
export function useExportDialog(kind: 'map' | 'region') {
  const [search, setSearch] = useSearchParams()
  const [manual, setManual] = useState(false)
  const minecraft = kind === 'region' && search.get('export') === 'minecraft'
  const linked = minecraft || search.get('export') === kind
  function close() {
    setManual(false)
    if (linked) {
      const next = new URLSearchParams(search)
      next.delete('export')
      setSearch(next, { replace: true })
    }
  }
  return { open: manual || linked, linked, minecraft, show: () => setManual(true), close }
}
