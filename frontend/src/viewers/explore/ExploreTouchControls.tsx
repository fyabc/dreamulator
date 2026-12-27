import { useEffect, useRef, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import AtlasIcon from '../../components/AtlasIcon'
import type { ExploreCameraController } from './exploreCamera'
import './exploreTouchControls.css'

interface Props {
  controller: ExploreCameraController
  mode: 'ground' | 'fly'
}

export default function ExploreTouchControls({ controller, mode }: Props) {
  const { t } = useTranslation('map')
  const knob = useRef<HTMLSpanElement>(null)
  const stick = useRef<{ id: number; x: number; y: number; radius: number } | null>(null)
  const lift = useRef<number | null>(null)

  useEffect(() => {
    const handle = knob.current
    const reset = () => {
      stick.current = null
      lift.current = null
      if (handle) handle.style.transform = ''
      controller.setMoveStick(0, 0)
      controller.setTouchLift(0)
    }
    const touch = window.matchMedia('(pointer: coarse)')
    touch.addEventListener('change', reset)
    window.addEventListener('blur', reset)
    window.addEventListener('resize', reset)
    document.addEventListener('visibilitychange', reset)
    return () => {
      reset()
      touch.removeEventListener('change', reset)
      window.removeEventListener('blur', reset)
      window.removeEventListener('resize', reset)
      document.removeEventListener('visibilitychange', reset)
    }
  }, [controller])

  // Changing the vertical buttons must not interrupt a held movement stick.
  useEffect(() => {
    lift.current = null
    controller.setTouchLift(0)
  }, [controller, mode])

  const move = (event: PointerEvent) => {
    const origin = stick.current
    if (!origin || origin.id !== event.pointerId) return
    const x = event.clientX - origin.x
    const y = event.clientY - origin.y
    const distance = Math.hypot(x, y)
    const radius = origin.radius
    const deadZone = 0.12
    const amount = Math.max(0, Math.min(1, (distance / radius - deadZone) / (1 - deadZone)))
    const scale = amount / Math.max(1, distance)
    controller.setMoveStick(-y * scale, x * scale)
    if (knob.current) knob.current.style.transform = `translate(${x * scale * radius}px, ${y * scale * radius}px)`
  }
  const stop = (event: PointerEvent) => {
    if (stick.current?.id === event.pointerId) {
      stick.current = null
      controller.setMoveStick(0, 0)
      if (knob.current) knob.current.style.transform = ''
    }
    if (lift.current === event.pointerId) {
      lift.current = null
      controller.setTouchLift(0)
    }
  }

  const altitude = (direction: 1 | -1) => (
    <button type="button" data-testid={direction > 0 ? 'explore-rise' : 'explore-descend'}
      onPointerDown={event => {
        if (lift.current !== null || event.button !== 0) return
        event.currentTarget.setPointerCapture(event.pointerId)
        lift.current = event.pointerId
        controller.setTouchLift(direction)
      }}
      onKeyDown={event => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          controller.setTouchLift(direction)
        }
      }}
      onKeyUp={event => {
        if (event.key === 'Enter' || event.key === ' ') controller.setTouchLift(0)
      }}
      onBlur={() => { if (lift.current === null) controller.setTouchLift(0) }}>
      <AtlasIcon name="arrow" className={direction > 0 ? '-rotate-90' : 'rotate-90'} />
      {t(direction > 0 ? 'explore.rise' : 'explore.descend')}
    </button>
  )

  return <div className="explore-motion" onPointerUp={stop} onPointerCancel={stop} onLostPointerCapture={stop}>
    <div className="explore-stick" data-testid="explore-stick" aria-hidden="true"
      onPointerDown={event => {
        if (stick.current || event.button !== 0) return
        const el = event.currentTarget
        el.setPointerCapture(event.pointerId)
        const rect = el.getBoundingClientRect()
        stick.current = { id: event.pointerId, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2,
          radius: rect.width * 0.32 }
        move(event)
      }}
      onPointerMove={move}>
      <svg viewBox="0 0 100 100">
        {[0, 90, 180, 270].map(angle =>
          <path key={angle} d="M44 15l6-5 6 5" transform={`rotate(${angle} 50 50)`} />)}
      </svg>
      <span ref={knob} />
    </div>
    <div className="explore-lift" key={mode}>
      {mode === 'ground' ? <>
        <button type="button" data-testid="explore-takeoff" onClick={() => controller.takeOff()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 21h16M12 17V3m-6 6 6-6 6 6"/></svg>
          {t('explore.takeOff')}
        </button>
        <button type="button" data-testid="explore-jump" onClick={() => controller.jump()}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 19Q12 -9 20 15m0-7v8l-7-3"/></svg>
          {t('explore.jump')}
        </button>
      </> : <>{altitude(1)}{altitude(-1)}</>}
    </div>
  </div>
}
