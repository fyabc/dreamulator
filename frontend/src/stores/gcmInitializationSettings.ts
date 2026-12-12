import { create } from 'zustand'
import { defaultGcmInitialization, isGcmInitializationStrategy, type GcmInitializationStrategy } from '../eps/mapInitialization'

const storageKey = 'dreamulator-gcm-initialization'

/** Read the saved preference with the same default on API and static sites. */
function initialStrategy() {
  try {
    const stored = localStorage.getItem(storageKey)
    if (isGcmInitializationStrategy(stored)) return stored
  } catch {
    // The preference still works for the current page when storage is unavailable.
  }
  return defaultGcmInitialization
}

export const useGcmInitializationSettings = create<{
  strategy: GcmInitializationStrategy
  setStrategy: (strategy: GcmInitializationStrategy) => void
}>((set) => ({
  strategy: initialStrategy(),
  setStrategy: strategy => {
    try {
      localStorage.setItem(storageKey, strategy)
    } catch {
      // Private browser sessions may disable storage.
    }
    set({ strategy })
  },
}))
