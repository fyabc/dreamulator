import { useTranslation } from 'react-i18next'
import { formatUccCode } from '../../api/yearlyClimate'
import type { ClimateDescriptors, UccClassParts } from '../../climate-core/uccDescriptors'
import { uccClassColor } from '../../viewers/map/utils/colorScales'
import { ClimateClassCode, FieldGroup, FieldValue } from './MapInspectorFields'

/** Present the same annual diagnostics for published climate and EPS trials. */
export default function ClimateDescription({ values, classification, precipHint, basis, defaultOpen }: {
  values: ClimateDescriptors; classification: UccClassParts | null
  precipHint: string; basis?: string; defaultOpen: boolean
}) {
  const { t } = useTranslation('map')
  const code = classification && formatUccCode(classification)
  const metric = ({ value, status }: ClimateDescriptors['aridity'], percent = false) =>
    status === 'valid' && Number.isFinite(value) ? percent ? `${(value * 100).toFixed(0)}%` : value.toFixed(2)
      : t(`descStatus.${status}`, { defaultValue: t('descStatus.not_applicable') })

  let classificationRow = null
  if (classification && code) {
    const { thermal, supply, isLand, modifiers, shape, phase } = classification
    const classLabel = supply ? `uccClass.${thermal}/${supply}` : isLand ? `uccThermal.${thermal}` : `uccClass.${thermal}`
    const name = [t(classLabel), ...(modifiers & 1 ? [t('uccMod.continental')] : []),
      ...(modifiers & 2 ? [t('uccMod.waterStress')] : []), ...(modifiers & 4 ? [t('uccMod.highland')] : []),
      ...(shape ? [t(`uccShape.${shape}`)] : []), ...(phase ? [t(`uccPhase.${phase}`)] : [])].join(' · ')
    classificationRow = <FieldValue label={t('inspector.uccClass')} hint={t('tooltip.uccClass')}>
      <ClimateClassCode code={code} color={uccClassColor(thermal, supply || null, !isLand)} hint={name} />
    </FieldValue>
  }
  return <FieldGroup icon="chart" label={t('inspector.yearlyClimate')} defaultOpen={defaultOpen}>
    {basis && <FieldValue label={t('playground:epsPreview.samplePeriod')}>{basis}</FieldValue>}
    {classificationRow}
    <FieldValue label={t('inspector.descMeanTemp')} hint={t('tooltip.descMeanTemp')}>
      {values.meanC.toFixed(1)} °C
    </FieldValue>
    <FieldValue label={t('inspector.descMinMaxTemp')} hint={t('tooltip.descMinMaxTemp')}>
      {values.minC.toFixed(1)}/{values.maxC.toFixed(1)} °C
    </FieldValue>
    <FieldValue label={t('inspector.descTempRange')} hint={t('tooltip.descTempRange')}>
      {values.rangeC.toFixed(1)} °C
    </FieldValue>
    <FieldValue label={t('inspector.descBelowFreeze', { threshold: values.freezeThresholdC })} hint={t('tooltip.descBelowFreeze')}>
      {(values.belowFraction * 100).toFixed(0)}%
    </FieldValue>
    <FieldValue label={t('inspector.precipTotal')} hint={precipHint}>
      {Number.isFinite(values.rainMm) ? `${Math.round(values.rainMm)} mm` : '—'}
    </FieldValue>
    <FieldValue label={t('inspector.descAridity')} hint={t('tooltip.descAridity')}>{metric(values.aridity)}</FieldValue>
    <FieldValue label={t('inspector.descDeficit')} hint={t('tooltip.descDeficit')}>{metric(values.deficit, true)}</FieldValue>
    <FieldValue label={t('inspector.descConcentration')} hint={t('tooltip.descConcentration')}>
      {Number.isFinite(values.concentration) ? values.concentration.toFixed(2) : t('inspector.descNoPrecip')}
    </FieldValue>
  </FieldGroup>
}
