import { Link } from 'react-router-dom'
import { worldOverviewPath } from '../../projects/projectStore'

/** Show a view's actionable empty state in its viewport. */
export function WorldViewNotice({ world, branch, title, description, action, error = false }: {
  world: string
  branch: string | null
  title: string
  description: string
  action: string
  error?: boolean
}) {
  const overview = worldOverviewPath(world) + (branch ? `?${new URLSearchParams({ branch })}` : '')
  return <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto px-5 py-8">
    <div role={error ? 'alert' : 'status'} className="max-w-md space-y-3 text-center">
      <h2 className="text-lg font-semibold text-gray-100">{title}</h2>
      <p className="text-sm leading-relaxed text-gray-300">{description}</p>
      <Link to={overview} className="atlas-tool-button font-medium text-neon-cyan">{action}</Link>
    </div>
  </div>
}
