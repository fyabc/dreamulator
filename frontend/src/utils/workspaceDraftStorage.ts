/** Drafts are local to the tab. A missing storage capability leaves an in-memory session. */
export function readWorkspaceDraft<Value>(key: string): Value | null {
  try {
    const saved = sessionStorage.getItem(key)
    return saved ? JSON.parse(saved) as Value : null
  } catch {
    return null
  }
}

export function writeWorkspaceDraft(key: string, value: object | null) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value))
    else sessionStorage.removeItem(key)
  } catch {
    // The in-memory draft remains available.
  }
}
