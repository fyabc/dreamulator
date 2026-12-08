import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'

interface MapPanelExpandButtonsProps {
  leftCollapsed: boolean
  rightCollapsed: boolean
  onExpandLeft: () => void
  onExpandRight: () => void
}

export function MapPanelExpandButtons({
  leftCollapsed,
  rightCollapsed,
  onExpandLeft,
  onExpandRight,
}: MapPanelExpandButtonsProps) {
  const { t } = useTranslation('map')
  return (
    <>
      {leftCollapsed && (
        <div className="absolute left-2 top-2 z-30">
          <button
            type="button"
            onClick={onExpandLeft}
            title={t('workbench.showLayerPanel')}
            aria-label={t('workbench.showLayerPanel')}
            className="inline-flex size-8 items-center justify-center rounded border border-space-border bg-space-panel/90 text-gray-300 shadow-lg hover:border-neon-cyan hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan"
          >
            <AtlasIcon name="layers" className="size-4" />
          </button>
        </div>
      )}
      {rightCollapsed && (
        <div className="absolute right-2 top-2 z-30">
          <button
            type="button"
            onClick={onExpandRight}
            title={t('workbench.showInspectorPanel')}
            aria-label={t('workbench.showInspectorPanel')}
            className="inline-flex size-8 items-center justify-center rounded border border-space-border bg-space-panel/90 text-gray-300 shadow-lg hover:border-neon-cyan hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan"
          >
            <AtlasIcon name="chart" className="size-4" />
          </button>
        </div>
      )}
    </>
  )
}
