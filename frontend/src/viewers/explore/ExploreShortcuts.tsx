import { memo, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ExploreRegime } from './exploreCamera'
import './exploreShortcuts.css'

const durationMs = 6000
const seen = new Set<ExploreRegime>()

export default memo(function ExploreShortcuts({ regime }: { regime: ExploreRegime }) {
  const { t } = useTranslation('map')
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    const key = `dreamulator:explore:shortcuts:${regime}`
    let shown = seen.has(regime)
    try { shown ||= sessionStorage.getItem(key) === '1' } catch { /* Memory only. */ }
    let timer: number
    const show = () => {
      window.clearTimeout(timer)
      setVisible(true)
      seen.add(regime)
      try { sessionStorage.setItem(key, '1') } catch { /* Memory only. */ }
      timer = window.setTimeout(() => setVisible(false), durationMs)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '?' && event.key !== '？') return
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
      const el = event.target
      if (el instanceof HTMLElement && (el.isContentEditable || el.closest('input, textarea, select, [role="textbox"]'))) return
      show()
    }
    // A deep link can pass briefly through space on its way to the ground.
    if (!shown && !window.matchMedia('(pointer: coarse)').matches) timer = window.setTimeout(show, 350)
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('keydown', onKey)
    }
  }, [regime])

  const space = t('explore.shortcuts.space')
  const wheel = [t('explore.shortcuts.wheel'), t('explore.shortcuts.zoom')]
  const move = ['WASD', t('explore.shortcuts.move')]
  const orbit = ['V', t('explore.orbit')]
  const land = ['L', t('explore.land')]
  const hints = {
    space: [
      [t('explore.shortcuts.drag'), t('explore.shortcuts.rotate')], wheel,
      [t('explore.shortcuts.doubleClick'), t('explore.nav.fly')],
    ],
    orbit: [
      [t('explore.shortcuts.drag'), t('explore.shortcuts.rotate')], wheel,
      ['WASD', t('explore.shortcuts.pan')], ['V', t('explore.firstPerson')], land,
    ],
    ground: [
      move, ['Shift', t('explore.shortcuts.sprint')], [space, t('explore.jump')],
      [`${space} ×2`, t('explore.takeOff')], orbit,
    ],
    fly: [move, [space, t('explore.rise')], ['Shift', t('explore.descend')], orbit, land],
  }[regime]

  return <div className="explore-shortcuts" data-visible={visible} data-mode={regime}
    role="group" aria-label={t('explore.shortcuts.title')} aria-hidden={!visible}>
    {hints.map(([key, label]) => <span key={key}><kbd>{key}</kbd>{label}</span>)}
    <span><kbd>?</kbd>{t('explore.shortcuts.replay')}</span>
  </div>
})
