/** The browser preference supplies the initial state of a new GCM session. */
export type GcmInitializationStrategy = 'fast' | 'fixed288'

/** The global preference remains fast or fixed. A custom start belongs to one trial. */
export type GcmStart = GcmInitializationStrategy | { strategy: 'custom'; temperatureK: number }

export const minimumStartK = 220
export const maximumStartK = 330
export function validStartTemperature(value: number) {
  return Number.isFinite(value) && value >= minimumStartK && value <= maximumStartK
}

export interface GcmInitialization {
  strategy: GcmInitializationStrategy | 'custom'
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
  if (value?.strategy === 'custom') return validStartTemperature(value.temperatureK) && value.fallback === undefined
  return value != null && isGcmInitializationStrategy(value.strategy) &&
    (value.strategy === 'fixed288'
      ? value.temperatureK === fixedGcmInitialization.temperatureK && (value.fallback === undefined || value.fallback === 'zeroCo2')
      : Number.isFinite(value.temperatureK) && value.temperatureK > 0 && value.fallback === undefined)
}
