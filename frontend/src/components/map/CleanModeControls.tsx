import { useTranslation } from 'react-i18next'
import AtlasIcon from '../AtlasIcon'

/**
 * Shared clean-view (recording/focus mode) entry button and exit button.
 * Used identically across 2D Map, 3D Globe, and 3D Stellar System viewers.
 */
export function CleanModeButton({ onEnter }: { onEnter: () => void }) {
  const { t } = useTranslation('map')
  return (
    <button
      type="button"
      onClick={onEnter}
      className="h-9 rounded-full flex items-center gap-1.5 px-2.5 text-sm border bg-space-panel/80 text-gray-400 border-space-border hover:text-neon-cyan hover:border-neon-cyan/40 shadow-lg transition-colors"
      title={t('label.cleanMode')}
      aria-label={t('label.cleanMode')}
    >
      <AtlasIcon name="frame" className="size-4" />
      <span className="hidden text-xs xl:inline">{t('label.focus')}</span>
    </button>
  )
}

/**
 * Invisible until hovered or focused, so it never pollutes a recording.
 */
export function CleanModeExitButton({ onExit }: { onExit: () => void }) {
  const { t } = useTranslation('map')
  return (
    <button
      type="button"
      onClick={onExit}
      className="absolute top-2 right-2 z-[550] w-9 h-9 rounded-full bg-space-panel/80 border border-space-border flex items-center justify-center text-gray-400 hover:text-neon-cyan hover:border-neon-cyan/40 opacity-0 hover:opacity-100 focus-visible:opacity-100 transition-opacity"
      title={t('label.cleanExit')}
      aria-label={t('label.cleanExit')}
    >
      ✕
    </button>
  )
}
