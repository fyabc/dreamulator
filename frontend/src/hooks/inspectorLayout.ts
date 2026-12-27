export type InspectorPreference = 'auto' | 'pinned' | 'collapsed'
export type InspectorLayout = 'hidden' | 'floating' | 'docked'

export function readInspectorPreference(value: string | null): InspectorPreference {
  // '0' used to be written on every first visit, even without a user action.
  if (value === '1') return 'collapsed'
  return value === 'pinned' ? 'pinned' : 'auto'
}

export function inspectorLayout(preference: InspectorPreference, hasSelection: boolean, hasReadings: boolean): InspectorLayout {
  if (preference === 'collapsed') return 'hidden'
  if (preference === 'pinned' || hasReadings) return 'docked'
  return hasSelection ? 'floating' : 'hidden'
}
