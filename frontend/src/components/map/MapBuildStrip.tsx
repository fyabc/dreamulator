import { Fragment } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'
import type { BuildJob, BuildPlan } from '../../api/buildJobs'
import { layerIcon, layerNodeState, type LayerNodeState } from './layerStripState'

const NODE_CLASS: Record<LayerNodeState, string> = {
  unverified: 'border-dashed border-slate-500 bg-space-surface text-slate-300',
  fresh: 'border-emerald-700/50 bg-emerald-900/20 text-emerald-300/70',
  stale: 'border-amber-300/60 bg-amber-400/10 text-amber-200',
  absent: 'border-space-border bg-space-surface text-slate-500',
  upstream: 'border-amber-300/35 bg-transparent text-amber-200/60',
  pending: 'border-dashed border-amber-300/40 text-amber-200/60',
  running: 'border-neon-cyan bg-neon-cyan/10 text-neon-cyan motion-safe:animate-pulse',
  succeeded: 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300',
  failed: 'border-red-400/60 bg-red-500/15 text-red-300',
  not_run: 'border-dashed border-space-border text-slate-600 opacity-60',
}

const BADGE: Partial<Record<LayerNodeState, string>> = {
  upstream: '↑',
  succeeded: '✓',
  failed: '×',
}

function connectorClass(next: LayerNodeState): string {
  switch (next) {
    case 'stale':
    case 'pending':
      return 'bg-amber-300/50'
    case 'upstream':
      return 'bg-amber-300/25'
    case 'running':
      return 'bg-neon-cyan/60'
    case 'succeeded':
      return 'bg-emerald-600/50'
    case 'failed':
      return 'bg-red-500/50'
    default:
      return 'bg-space-border'
  }
}

/** Show per-layer states inside the build details. */
export default function MapBuildStrip({ plan, job, active }: {
  plan: BuildPlan
  job: BuildJob | null
  active: boolean
}) {
  const { t } = useTranslation('map')
  const label = (name: string) => t(`worlds:layer.${name}`)
  const recompute = new Set(plan.recompute)
  const nodes = plan.layers.map(layer => ({
    layer,
    state: layerNodeState(layer, { active, recompute, job }),
  }))
  if (!nodes.length) return null
  return <div aria-hidden="true" className="flex items-center">
    {nodes.map(({ layer, state }, index) => (
      <Fragment key={layer.name}>
        {index > 0 && <span className={`h-px w-1.5 shrink-0 ${connectorClass(state)}`} />}
        <span title={`${label(layer.name)} · ${t(`buildPlan.state.${state}`)}`}
          data-layer={layer.name} data-state={state}
          className={`relative flex size-5 shrink-0 items-center justify-center rounded-full border ${NODE_CLASS[state]}`}>
          <AtlasIcon name={layerIcon(layer.name)} className="size-3" />
          {BADGE[state] && (
            <span className="absolute -right-0.5 -top-0.5 text-[8px] leading-none">{BADGE[state]}</span>
          )}
        </span>
      </Fragment>
    ))}
  </div>
}
