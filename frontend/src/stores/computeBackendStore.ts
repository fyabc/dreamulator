import { create } from 'zustand'

const STORAGE_KEY = 'dreamulator-compute-backend'

interface ComputeBackendState {
  /** The backend the user chose per job; a job without an entry follows the automatic order. */
  preferred: Record<string, string>
  prefer: (job: string, id: string | null) => void
}

function loadInitial(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    if (!parsed || typeof parsed !== 'object') return {}
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    )
  } catch {
    return {}
  }
}

function save(preferred: Record<string, string>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(preferred))
  } catch {
    // ignore storage quota / private mode errors
  }
}

export const useComputeBackendStore = create<ComputeBackendState>((set, get) => ({
  preferred: loadInitial(),
  prefer: (job, id) => {
    const preferred = { ...get().preferred }
    if (id === null) delete preferred[job]
    else preferred[job] = id
    set({ preferred })
    save(preferred)
  },
}))
