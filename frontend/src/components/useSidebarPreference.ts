import { useState } from 'react'

type Group = 'viewer' | 'workspace'

function readPreference(group: Group): boolean {
  try {
    // Respect an explicit pre-split preference until this group has its own.
    const stored = localStorage.getItem(`sidebar-collapsed-${group}`) ?? localStorage.getItem('sidebar-collapsed')
    if (stored === 'true' || stored === 'false') return stored === 'true'
  } catch {
    // Storage may be blocked. Keep the in-memory choice for this session.
  }
  return group === 'viewer'
}

export function useSidebarPreference(group: Group) {
  const [collapsed, setCollapsed] = useState(() => ({
    viewer: readPreference('viewer'),
    workspace: readPreference('workspace'),
  }))

  function toggle() {
    const next = !collapsed[group]
    setCollapsed({ ...collapsed, [group]: next })
    try {
      localStorage.setItem(`sidebar-collapsed-${group}`, String(next))
    } catch {
      // The toggle still works when storage is unavailable.
    }
  }

  return [collapsed[group], toggle] as const
}
