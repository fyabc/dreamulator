/** The browser preference supplies the initial state of a new GCM session. */
export type GcmInitializationStrategy = 'fast' | 'fixed288'

export interface GcmInitialization {
  strategy: GcmInitializationStrategy
  temperatureK: number
  fallback?: 'zeroCo2'
}

export const defaultGcmInitialization: GcmInitializationStrategy = 'fast'
export const fixedGcmInitialization: Readonly<GcmInitialization> = { strategy: 'fixed288', temperatureK: 288 }

export function isGcmInitializationStrategy(value: unknown): value is GcmInitializationStrategy {
  return value === 'fast' || value === 'fixed288'
}

/** Validate the saved scalar before using it to reconstruct the solver request. */
export function validGcmInitialization(value: GcmInitialization) {
  return value != null && isGcmInitializationStrategy(value.strategy) &&
    (value.strategy === 'fixed288'
      ? value.temperatureK === fixedGcmInitialization.temperatureK && (value.fallback === undefined || value.fallback === 'zeroCo2')
      : Number.isFinite(value.temperatureK) && value.temperatureK > 0 && value.fallback === undefined)
}
