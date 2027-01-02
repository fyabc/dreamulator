// Both the API and browser distinguish a changed revision from a temporary write lock.
export function editFailure(error: unknown) {
  if (!error) return null
  if (!(error instanceof Error)) return 'error'
  const apiConflict = 'status' in error && error.status === 409
  const message = error.message
  if (/^(branch_busy|busy)$|already active/i.test(message)) return 'busy'
  if (['InvalidStateError', 'WorldChangedError', 'NotFoundError', 'NotReadableError'].includes(error.name) ||
      ['stale', 'changed', 'conflict'].includes(message) || (apiConflict && /changed since/i.test(message))) return 'conflict'
  if (apiConflict || ['Read-only world', 'fork', 'terrain_pin', 'protected'].includes(message)) return 'readonly'
  return 'error'
}
