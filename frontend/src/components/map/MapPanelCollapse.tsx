import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'

interface MapPanelHeaderProps {
  side: 'left' | 'right'
  onCollapse: () => void
}

export function MapPanelHeader({ side, onCollapse }: MapPanelHeaderProps) {
  const { t } = useTranslation('map')
  if (side === 'left') {
    return (
      <div className="flex items-center gap-1.5 border-b border-space-border px-2 py-1">
        <button
          type="button"
          onClick={onCollapse}
          title={t('workbench.collapseLayerPanel')}
          aria-label={t('workbench.collapseLayerPanel')}
          className="inline-flex size-6 items-center justify-center rounded text-gray-400 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan"
        >
          <AtlasIcon name="back" className="size-3.5" />
        </button>
        <h2 className="text-xs font-semibold uppercase leading-none tracking-wide text-gray-500">
          {t('workbench.layerPanel')}
        </h2>
      </div>
    )
  }
  return (
    <div className="flex items-center justify-between gap-1.5 border-b border-space-border px-2 py-1">
      <h2 className="text-xs font-semibold uppercase leading-none tracking-wide text-gray-500">
        {t('workbench.inspectorPanel')}
      </h2>
      <button
        type="button"
        onClick={onCollapse}
        title={t('workbench.collapseInspectorPanel')}
        aria-label={t('workbench.collapseInspectorPanel')}
        className="inline-flex size-6 items-center justify-center rounded text-gray-400 hover:bg-space-surface hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan"
      >
        <AtlasIcon name="arrow" className="size-3.5" />
      </button>
    </div>
  )
}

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
