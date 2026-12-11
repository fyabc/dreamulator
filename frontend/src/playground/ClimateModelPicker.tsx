import { useTranslation } from 'react-i18next'
import { climateModels, type ClimateModel } from './climateModels'
import { LabTabs } from './LabTabs'

export function ClimateModelPicker({ id, value, onChange }: {
  id: string
  value: ClimateModel
  onChange: (value: ClimateModel) => void
}) {
  const { t } = useTranslation('playground')
  return <LabTabs id={id} label={t('ebm.model.label')} value={value} onChange={onChange}
    options={climateModels.map(model => ({ value: model, label: t(`ebm.model.${model === 'ebm' ? 'fast' : model}.name`) }))} />
}
