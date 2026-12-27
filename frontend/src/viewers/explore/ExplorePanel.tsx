import { useEffect, useRef, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../../components/AtlasIcon'
import './explorePanel.css'

interface Props {
  title: string
  className: string
  children: ReactNode
  action?: ReactNode
  onClose: () => void
}

/** Non-modal tools share the same placement and keyboard behaviour. */
export default function ExplorePanel({ title, className, children, action, onClose }: Props) {
  const { t } = useTranslation('map')
  const head = useRef<HTMLElement>(null)
  useEffect(() => {
    if (document.activeElement?.matches(':focus-visible')) head.current?.querySelector('button')?.focus({ preventScroll: true })
  }, [])

  return <aside className={`explore-overlay ${className}`} aria-label={title}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.stopPropagation()
        onClose()
      }
    }}>
    <header ref={head} className="explore-overlay-head">
      <h2>{title}</h2>
      {action}
      <button type="button" onClick={onClose} aria-label={t('inspector.close')} title={t('inspector.close')}>
        <AtlasIcon name="close" className="size-4" />
      </button>
    </header>
    {children}
  </aside>
}
