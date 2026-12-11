export const climateModels = ['ebm', 'eps', 'epsPlus'] as const
export type ClimateModel = typeof climateModels[number]
