import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { worldOverviewPath } from '../projects/projectStore'
import { checkWebGL2 } from '../viewers/map/gpuCaps'
import AtlasIcon from './AtlasIcon'

interface Props {
  view: 'map' | 'viewer3d' | 'city' | 'explore' | 'playground'
  children: ReactNode
}

/** Keep the route and workspace intact while the graphics device is unavailable. */
export default function WebGLView({ view, children }: Props) {
  const { t } = useTranslation()
  const { worldName } = useParams()
  const [search] = useSearchParams()
  const [issue, setIssue] = useState(checkWebGL2)
  const [attempt, setAttempt] = useState(0)
  if (!issue) return children

  const branch = search.get('branch')
  const overview = worldName ? worldOverviewPath(worldName) : '/worlds'
  const query = worldName && branch ? '?' + new URLSearchParams({ branch }) : ''

  return (
    <div className="grid min-h-full place-items-center px-4 py-6 sm:p-8">
      <section aria-labelledby="webgl-title" className="w-full max-w-lg rounded-2xl border border-space-border bg-space-panel p-5 sm:p-8">
        <div className="mb-4 flex items-center gap-2 text-sm font-medium text-neon-cyan">
          <AtlasIcon name="globe" />{t(`nav.${view}`)}
        </div>
        <h2 id="webgl-title" className="text-xl font-semibold text-gray-100">{t('webgl.title')}</h2>
        <p className="mt-3 text-sm leading-relaxed text-gray-300">{t(`webgl.${issue}`)}</p>
        <p className="mt-3 text-sm leading-relaxed text-gray-300">{t('webgl.advice')}</p>
        <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2">
          <button type="button" className="atlas-primary" onClick={() => {
            setIssue(checkWebGL2())
            setAttempt(n => n + 1)
          }}>{t('webgl.retry')}</button>
          <Link to={overview + query} className="atlas-text-action">
            {worldName ? t('webgl.overview') : t('nav.worlds')}<AtlasIcon name="arrow" className="size-4" />
          </Link>
        </div>
        <div role="status" className="text-sm text-amber-200">
          {attempt > 0 && <p key={attempt} className="mt-4">{t('webgl.stillUnavailable')}</p>}
        </div>
      </section>
    </div>
  )
}
