import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'

interface MapPanelHeaderProps {
  side: 'left' | 'right'
  onCollapse: () => void
  pin?: { pinned: boolean; pin: () => void; unpin: () => void }
}

export function MapPanelHeader({ side, onCollapse, pin }: MapPanelHeaderProps) {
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
    <div className="flex items-center gap-1 border-b border-space-border px-2 py-1">
      <h2 className="mr-auto text-xs font-semibold leading-tight text-space-muted">
        {t('workbench.inspectorPanel')}
      </h2>
      {pin && <button
        type="button"
        onClick={pin.pinned ? pin.unpin : pin.pin}
        aria-pressed={pin.pinned}
        aria-label={t('workbench.pinInspector')}
        title={pin.pinned ? t('workbench.autoInspector') : t('workbench.pinInspector')}
        className="inline-flex size-7 items-center justify-center rounded text-gray-400 hover:bg-space-surface hover:text-neon-cyan aria-pressed:bg-space-active aria-pressed:text-neon-cyan"
      >
        <AtlasIcon name="pin" className="size-4" />
      </button>}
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
  inspectorLabel?: boolean
}

export function MapPanelExpandButtons({
  leftCollapsed,
  rightCollapsed,
  onExpandLeft,
  onExpandRight,
  inspectorLabel,
}: MapPanelExpandButtonsProps) {
  const { t } = useTranslation('map')
  return (
    <>
      {leftCollapsed && (
        <div className="absolute left-2 top-2 z-30">
          <button
            type="button"
            data-tutorial-anchor="openLayers"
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
            data-tutorial-anchor={inspectorLabel ? 'inspector' : undefined}
            onClick={onExpandRight}
            title={t('workbench.showInspectorPanel')}
            aria-label={t('workbench.showInspectorPanel')}
            className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-space-border bg-space-panel/95 text-xs text-gray-300 shadow-lg hover:border-neon-cyan hover:text-neon-cyan focus-visible:outline focus-visible:outline-neon-cyan ${inspectorLabel ? 'px-2.5' : 'w-8'}`}
          >
            <AtlasIcon name="chart" className="size-4" />
            {inspectorLabel && t('workbench.metrics')}
          </button>
        </div>
      )}
    </>
  )
}
