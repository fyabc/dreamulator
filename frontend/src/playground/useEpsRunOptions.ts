import { useCallback, useMemo, useState } from 'react'
import { isGcmInitializationStrategy, validStartTemperature, type GcmStart } from '../eps/mapInitialization'
import { continuous, validRunPlan, type RunPlan } from '../eps/runControl'
import { readWorkspaceDraft, writeWorkspaceDraft } from '../utils/workspaceDraftStorage'
import { useGcmInitializationSettings } from '../stores/gcmInitializationSettings'

type NewRun = { initial: 'follow' | GcmStart; plan: RunPlan }
const defaults: NewRun = { initial: 'follow', plan: continuous }

function validInitial(initial: NewRun['initial']) {
  return initial === 'follow' || isGcmInitializationStrategy(initial) ||
    (initial?.strategy === 'custom' && validStartTemperature(initial.temperatureK))
}

/** Keep new-run choices local to this tab and planet. Resuming a checkpoint never replaces them. */
export function useEpsRunOptions(scope: string | null) {
  const pref = useGcmInitializationSettings(state => state.strategy)
  const key = 'dreamulator-eps-options-v1:' + scope
  const [local, setLocal] = useState<{ key: string; value: NewRun } | null>(null)
  const value = useMemo(() => {
    if (local?.key === key) return local.value
    const stored = readWorkspaceDraft<NewRun>(key)
    return stored && validInitial(stored.initial) && validRunPlan(stored.plan) ? stored : defaults
  }, [key, local])
  const change = useCallback((next: NewRun) => {
    setLocal({ key, value: next })
    if (validInitial(next.initial) && validRunPlan(next.plan)) writeWorkspaceDraft(key, next)
  }, [key])
  return { ...value, pref, start: value.initial === 'follow' ? pref : value.initial,
    valid: validInitial(value.initial) && validRunPlan(value.plan),
    modified: value.initial !== 'follow' || value.plan.mode !== 'continuous',
    setInitial: (initial: NewRun['initial']) => change({ ...value, initial }),
    setPlan: (plan: RunPlan) => change({ ...value, plan }),
    reset: () => change(defaults) }
}
