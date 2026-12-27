import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../components/AtlasIcon'
import { guideForRoute, observeTutorialRoute, startTopicTour, stepTopicTour, tutorialFlow, tutorialStartPath, useWorkflowTutorial, type TutorialProgress } from './tutorialProgress'
import { topicStepRoute, topicTourDef, type TopicTour } from './tutorialTopics'
import './workflowTutorial.css'

export function TutorialEntry({ restart = false, tour }: { restart?: boolean; tour?: TopicTour }) {
  const { t } = useTranslation('tutorial')
  const navigate = useNavigate()
  const activeProgress = useWorkflowTutorial(state => state.progress)
  const continuing = !tour && !restart && !!activeProgress && activeProgress.step !== 'done'
  const update = useWorkflowTutorial(state => state.update)
  return <button type="button" className="atlas-text-action workflow-guide-entry" onClick={() => {
    if (tour) {
      const next = startTopicTour(tour, tutorialFlow())
      update(() => next)
      navigate(topicStepRoute(topicTourDef(tour).steps[0]))
      return
    }
    const current = useWorkflowTutorial.getState().progress
    if (continuing && current) {
      update(() => ({ ...current, muted: false }))
      navigate(guideForRoute(current, '', '').to)
    } else {
      update(() => ({ flow: tutorialFlow(), step: 'source' }))
      navigate(tutorialStartPath)
    }
  }}><AtlasIcon name="help" />{t(tour ? 'topics.start' : continuing ? 'resume' : restart ? 'restart' : 'start')}</button>
}

export default function WorkflowTutorial() {
  const progress = useWorkflowTutorial(state => state.progress)
  return progress ? <ActiveTutorial progress={progress} /> : null
}

function ActiveTutorial({ progress }: { progress: TutorialProgress }) {
  const { t } = useTranslation('tutorial')
  const { pathname, search } = useLocation()
  const navigate = useNavigate()
  const update = useWorkflowTutorial(state => state.update)
  const guide = guideForRoute(progress, pathname, search)
  const isTopic = Boolean(progress.tour && progress.tour !== 'workflow')
  const topicStepIndex = guide.stepIndex ?? 0
  const topicStepCount = guide.stepCount ?? 0
  const panel = useRef<HTMLElement>(null)
  const target = useRef<HTMLElement | null>(null)
  const [layout, setLayout] = useState<{ name?: string; visible?: boolean; offscreen?: boolean; top?: number; left?: number }>({})
  const [dragPosition, setDragPosition] = useState<{ left: number; top: number } | null>(null)
  const drag = useRef<{ startX: number; startY: number; left: number; top: number; pointerId: number } | null>(null)
  const anchorKeys = guide.active && !progress.muted ? guide.anchors.join(' ') : ''

  useEffect(() => {
    const reset = () => setDragPosition(null)
    reset()
    window.addEventListener('resize', reset)
    return () => window.removeEventListener('resize', reset)
  }, [progress.step, pathname, progress.muted])

  useEffect(() => {
    update(current => current && observeTutorialRoute(current, pathname, search))
  }, [pathname, search, progress.step, update])

  useEffect(() => {
    const shell = document.querySelector('.atlas-shell')
    const card = panel.current
    if (!card || !shell || !anchorKeys) return
    const names = anchorKeys.split(' ')
    let frame = 0
    const measure = () => {
      frame = 0
      const candidates = [...shell.querySelectorAll<HTMLElement>('[data-tutorial-anchor]')]
      const found = names.map(name => candidates.find(element => element.dataset.tutorialAnchor === name &&
        isRendered(element))).find(Boolean) ?? null
      const changed = target.current !== found
      if (changed) {
        target.current?.removeAttribute('data-tutorial-highlight')
        target.current = found
      }
      let rect = found?.getBoundingClientRect()
      if (changed && found && rect && !inView(found, rect)) {
        found.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' })
        rect = found.getBoundingClientRect()
      }
      const visible = found && rect ? inView(found, rect) : false
      found?.toggleAttribute('data-tutorial-highlight', visible)
      // A nested monthly button is only useful if the chart beside it stays visible.
      const toolbar = found?.dataset.tutorialAnchor === 'openLayers' ? shell.querySelector('.atlas-map-toolbar') : null
      const bounds = (toolbar ?? found?.closest('details[open]'))?.getBoundingClientRect() ?? rect
      const position = bounds && visible ? positionGuide(bounds, card.offsetWidth, card.offsetHeight) : { top: undefined, left: undefined }
      const next = { name: found?.dataset.tutorialAnchor, visible, offscreen: !!found && !visible, ...position }
      setLayout(previous => previous.name === next.name && previous.visible === next.visible &&
        previous.offscreen === next.offscreen && previous.top === next.top && previous.left === next.left ? previous : next)
    }
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(measure) }
    const observer = new MutationObserver(schedule)
    observer.observe(shell, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['data-tutorial-anchor', 'hidden', 'open', 'aria-expanded'] })
    const resize = new ResizeObserver(schedule)
    resize.observe(card)
    resize.observe(shell)
    shell.addEventListener('transitionend', schedule)
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      observer.disconnect()
      resize.disconnect()
      shell.removeEventListener('transitionend', schedule)
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', schedule)
      window.cancelAnimationFrame(frame)
      target.current?.removeAttribute('data-tutorial-highlight')
      target.current = null
    }
  }, [anchorKeys, pathname])

  const toggle = () => update(current => current && { ...current, muted: !current.muted })
  const exit = () => update(() => null)
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const card = panel.current
    if (!card) return
    const rect = card.getBoundingClientRect()
    drag.current = { startX: event.clientX, startY: event.clientY, left: rect.left, top: rect.top, pointerId: event.pointerId }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* synthetic pointers have no active capture */ }
    event.preventDefault()
  }
  const moveDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = drag.current
    const card = panel.current
    if (!current || !card || current.pointerId !== event.pointerId) return
    const edge = 8
    const maxLeft = Math.max(edge, window.innerWidth - card.offsetWidth - edge)
    const maxTop = Math.max(edge, window.innerHeight - card.offsetHeight - edge)
    setDragPosition({
      left: Math.round(Math.min(maxLeft, Math.max(edge, current.left + event.clientX - current.startX))),
      top: Math.round(Math.min(maxTop, Math.max(edge, current.top + event.clientY - current.startY))),
    })
  }
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return
    drag.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const moveTopic = (delta: -1 | 1) => {
    const next = stepTopicTour(progress, delta)
    if (next === progress) return
    const nextGuide = guideForRoute(next, pathname, search)
    update(() => next)
    if (next.step !== 'done' && !nextGuide.active) {
      // Let the current page settle before navigating; some map pages sync their
      // own URL parameters during the same render and would otherwise overwrite
      // the new route.
      window.setTimeout(() => navigate(nextGuide.to), 0)
    }
  }
  if (progress.muted) return createPortal(<aside className="workflow-guide-dock" aria-label={t('label')}>
    <button type="button" className="atlas-tool-button" onClick={toggle}><AtlasIcon name="help" />{t('resume')}</button>
  </aside>, document.body)

  const name = anchorKeys && guide.anchors.find(anchor => anchor === layout.name) || progress.step
  const message = progress.step === 'temperature' || progress.step === 'monthly' ? progress.step
    : progress.flow === 'browser' && name === 'configure' ? 'configureBrowser'
      : progress.flow === 'browser' && name === 'build' ? 'browserBuild'
        : progress.flow === 'browser' && name === 'backup' ? 'browserBackup'
          : progress.flow === 'browser' && name === 'climate' ? 'climateBrowser'
            : progress.flow === 'browser' && name === 'refine' ? 'browserRefineRun' : name
  const done = progress.step === 'done'
  const anchored = !!anchorKeys && layout.visible && name === layout.name
  const placed = dragPosition
    ? {
        left: Math.max(8, Math.min(dragPosition.left, window.innerWidth - 8 - (panel.current?.offsetWidth ?? 0))),
        top: Math.max(8, Math.min(dragPosition.top, window.innerHeight - 8 - (panel.current?.offsetHeight ?? 0))),
      }
    : null
  const hint = isTopic
    ? guide.active && guide.hintKey ? t(guide.hintKey) : t('return.default')
    : t(guide.active ? `hint.${message}` : `return.${progress.step === 'backup' ? 'backup' : 'default'}`)
  return createPortal(<aside ref={panel} aria-label={t('label')} className="workflow-guide"
    style={placed ? { left: placed.left, top: placed.top, right: 'auto', bottom: 'auto' }
      : anchored ? { left: layout.left, top: layout.top, right: 'auto', bottom: 'auto' } : undefined}>
    <div className="workflow-guide-header">
      <div className="workflow-guide-heading" title={t('dragHint')}
        onPointerDown={startDrag} onPointerMove={moveDrag} onPointerUp={endDrag} onPointerCancel={endDrag}>
        <span aria-hidden="true" className="workflow-guide-grip" />
        <div>
          {!done && <span className="workflow-guide-count">{isTopic
            ? t('stepCount', { current: topicStepIndex + 1, total: topicStepCount })
            : t('chapterCount', { chapter: guide.chapter, total: 4 })}</span>}
          <strong>{t(done ? 'complete' : isTopic && guide.titleKey ? guide.titleKey : `chapters.${progress.flow}.${guide.chapter}`)}</strong>
        </div>
      </div>
      {!done && <>
        <button type="button" aria-label={t('minimize')} title={t('minimize')} onClick={toggle}>
          <AtlasIcon name="chevronDown" />
        </button>
        <button type="button" aria-label={t('exit')} title={t('exit')} onClick={exit}>
          <AtlasIcon name="close" />
        </button>
      </>}
    </div>
    <p aria-live="polite" aria-atomic="true">{hint}</p>
    <div className="workflow-guide-actions">
      {!guide.active && <Link className="workflow-guide-action" to={guide.to}>{t(isTopic ? 'openStep'
        : progress.step === 'backup' ? progress.flow === 'browser' ? 'openData' : 'openOverview' : 'openStep')}</Link>}
      {!!anchorKeys && layout.offscreen && name === layout.name && <button type="button" className="workflow-guide-action"
        onClick={() => locateTarget(target.current)}>{t('locate')}</button>}
      {isTopic && !done && <>
        {topicStepIndex > 0 && <button type="button" onClick={() => moveTopic(-1)}>{t('previous')}</button>}
        <button type="button" className="workflow-guide-next" onClick={() => moveTopic(1)}>
          {t(topicStepIndex < topicStepCount - 1 ? 'next' : 'finish')}
        </button>
      </>}
      {done && <button type="button" className="workflow-guide-next" onClick={exit}>{t('close')}</button>}
    </div>
  </aside>, document.body)
}

function locateTarget(element: HTMLElement | null) {
  if (!element) return
  element.scrollIntoView({ block: 'center', inline: 'nearest' })
  const selector = 'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), summary'
  const control = element.matches(selector) ? element : element.querySelector<HTMLElement>(selector)
  control?.focus({ preventScroll: true })
}

function isRendered(element: HTMLElement) {
  if (!element.getClientRects().length || element.closest('[hidden]') || getComputedStyle(element).visibility !== 'visible') return false
  for (let details = element.closest('details:not([open])'); details;
    details = details.parentElement?.closest('details:not([open])') ?? null) {
    if (!details.querySelector(':scope > summary')?.contains(element)) return false
  }
  return true
}

function inView(element: HTMLElement, rect: DOMRect) {
  const x = (rect.left + rect.right) / 2
  const y = (rect.top + rect.bottom) / 2
  if (x <= 0 || x >= document.documentElement.clientWidth || y <= 0 || y >= window.innerHeight) return false
  for (let parent = element.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
    const style = window.getComputedStyle(parent)
    if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
    const bounds = parent.getBoundingClientRect()
    if (style.overflowX !== 'visible' && (x < bounds.left || x > bounds.right)) return false
    if (style.overflowY !== 'visible' && (y < bounds.top || y > bounds.bottom)) return false
  }
  return true
}

function positionGuide(rect: DOMRect, width: number, height: number) {
  const viewport = document.documentElement.clientWidth
  const edge = 12
  const gap = 14
  const bounded = (value: number, available: number) => Math.round(Math.max(edge, Math.min(value, available - edge)))
  if (viewport >= 768 && rect.left - gap - width >= viewport / 4) {
    return { left: bounded(rect.left - gap - width, viewport - width), top: bounded(rect.top, window.innerHeight - height) }
  }
  if (viewport >= 768 && rect.right + gap + width <= viewport - edge) {
    return { left: bounded(rect.right + gap, viewport - width), top: bounded(rect.top, window.innerHeight - height) }
  }
  const roomBelow = window.innerHeight - rect.bottom - edge
  const roomAbove = rect.top - edge
  const below = roomBelow > roomAbove || (viewport >= 768 && roomBelow >= height + gap)
  const top = below ? rect.bottom + gap : rect.top - gap - height
  const left = viewport < 768 ? (viewport - width) / 2 : rect.left
  return { left: bounded(left, viewport - width), top: bounded(top, window.innerHeight - height) }
}
