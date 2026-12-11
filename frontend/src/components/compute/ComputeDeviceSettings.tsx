/**
 * ComputeDeviceSettings — the settings report of the compute devices: which
 * GPU the browser offers, which environment the local backend found, and how
 * to read the two. The refinement panel only shows the short status lines; the
 * explanations live here because every compute job shares the same devices.
 */

import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { isStaticMode } from '../../api/mode'
import HelpText from '../HelpText'
import { ComputeDeviceList } from './ComputeBackendSelect'
import { useSettingsDrawerStore } from '../../stores/settingsDrawerStore'
import { useTerrainDevices } from '../../viewers/packs/useTerrainDevices'

export default function ComputeDeviceSettings({ card }: { card: string }) {
  const { t } = useTranslation('common')
  const devices = useTerrainDevices({ local: !isStaticMode(), browser: true })
  const section = useSettingsDrawerStore((state) => state.section)
  const clearSection = useSettingsDrawerStore((state) => state.clearSection)
  const ref = useRef<HTMLElement>(null)
  // The refinement panel's help button opens the drawer on this section.
  useEffect(() => {
    if (section !== 'compute') return
    ref.current?.scrollIntoView({ block: 'start' })
    clearSection()
  }, [section, clearSection])

  return (
    <section ref={ref} className={card}>
      <div>
        <h2 className="text-base font-medium text-gray-100">{t('settings.compute.title')}</h2>
        <p className="text-xs text-gray-400 mt-0.5">{t('settings.compute.desc')}</p>
      </div>
      <ComputeDeviceList backends={devices.views} />
      <div className="space-y-2">
        <HelpText compact text={t('settings.compute.help')} />
        {!isStaticMode() && <HelpText compact text={t('settings.compute.lookup')} />}
      </div>
    </section>
  )
}
