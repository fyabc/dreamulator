import { useEffect, useId, useRef, useState, type MouseEvent, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router-dom'
import AtlasIcon, { type AtlasIconName } from '../../components/AtlasIcon'
import type { ExploreCameraCommand, ExploreRegime } from './exploreCamera'
import './exploreToolbar.css'

export type ExplorePanel = 'info' | 'time' | 'repo'
export interface ExploreCameraReadout {
  lat: number
  lon: number
  altKm: number
  aglM: number
  hdg: number
  pitch: number
}

interface Props {
  regime: ExploreRegime
  cam: ExploreCameraReadout | null
  cityPath?: string
  skyPossible: boolean
  panel: ExplorePanel | null
  activeButton: Ref<HTMLButtonElement>
  onPanel: (panel: ExplorePanel | null) => void
  onCommand: (action: ExploreCameraCommand['action']) => void
}

function distance(metres: number) {
  return metres >= 1000 ? `${(metres / 1000).toFixed(2)} km` : `${metres.toFixed(0)} m`
}

export default function ExploreToolbar({ regime, cam, cityPath, skyPossible, panel, activeButton, onPanel, onCommand }: Props) {
  const { t } = useTranslation('map')
  const [open, setOpen] = useState(false)
  const camera = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const controlsId = useId()
  const mode = t(`explore.regime.${regime}`)
  const orbit = regime === 'orbit'

  useEffect(() => {
    if (!open) return
    const dismiss = (event: PointerEvent) => {
      if (!camera.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])

  const closeCamera = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }
  const cameraAction = (command: ExploreCameraCommand['action']) => (event: MouseEvent<HTMLButtonElement>) => {
    // Pointer users should be able to hold Space immediately after takeoff.
    if (event.detail > 0) event.currentTarget.blur()
    if (open && event.detail === 0) closeCamera()
    else setOpen(false)
    onCommand(command)
  }
  const action = (id: ExplorePanel, anchor: string, icon: AtlasIconName, label: string, hint: string) => (
    <button type="button" ref={id === panel ? activeButton : undefined} className="atlas-tool-button explore-action" data-tutorial-anchor={anchor}
      title={hint} aria-label={label} aria-expanded={panel === id}
      onClick={() => onPanel(panel === id ? null : id)}>
      <AtlasIcon name={icon} className="size-[18px]" /><span>{label}</span>
      <span className="explore-short">{t(`explore.compact.${id}`)}</span>
    </button>
  )

  return <div className="explore-tools" data-tutorial-anchor="exploreTools">
    <div className="explore-camera" ref={camera}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false) }}
      onKeyDown={event => {
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          event.stopPropagation()
          closeCamera()
        }
      }}>
      <span data-tutorial-anchor="exploreRegime" className="explore-mode" title={t(`explore.regimeHelp.${regime}`)}>{mode}</span>
      <button type="button" className="atlas-tool-button explore-camera-toggle" data-tutorial-anchor="exploreRegime" ref={trigger}
        aria-label={t('explore.cameraMenu', { mode })} aria-expanded={open} aria-controls={controlsId}
        onClick={() => {
          if (!open) onPanel(null)
          setOpen(!open)
        }}>
        {mode}<AtlasIcon name="chevronDown" className="size-4" />
      </button>
      <div className="explore-camera-controls" id={controlsId}>
        {!cam && <span role="status" className="flex-1 text-sm text-space-muted">{t('explore.waitForCamera')}</span>}
        {cam && <div className="explore-readout" title={t('explore.posHint')}>
          <span>{t('explore.pos.lon')} {cam.lon.toFixed(2)}° · {t('explore.pos.lat')} {cam.lat.toFixed(2)}°</span>
          <span>{t('explore.pos.altitude')} {distance(cam.altKm * 1000)}
            {regime !== 'space' && <> · {t('explore.pos.agl')} {distance(cam.aglM)}</>}</span>
          <span>{t('explore.pos.hdg')} {cam.hdg.toFixed(0)}° · {t('explore.pos.pitch')} {cam.pitch.toFixed(0)}°</span>
        </div>}
        {cam && regime !== 'space' && <p className="explore-touch-hint">
          {t(orbit ? 'explore.touchOrbit' : 'explore.touchLens')}
        </p>}
        {regime !== 'space' && <button type="button" className="atlas-tool-button"
          title={t(orbit ? 'explore.firstPersonHint' : 'explore.orbitHint')}
          onClick={cameraAction('switchView')}>
          {t(orbit ? 'explore.firstPerson' : 'explore.orbit')}
        </button>}
        {regime === 'ground' && <button type="button" className="atlas-tool-button explore-takeoff"
          onClick={cameraAction('takeOff')}
          title={t('explore.takeOffHint')}>
          {t('explore.takeOff')}
        </button>}
        {(orbit || regime === 'fly') && <button type="button" className="atlas-tool-button"
          onClick={cameraAction('land')} title={t('explore.landHint')}>
          {t('explore.land')}
        </button>}
      </div>
    </div>
    {cityPath && <Link className="atlas-tool-button explore-action text-neon-cyan" to={cityPath}
      title={t('city.cityLayerActive')} aria-label={t('city.cityLayerActive')} data-testid="explore-city-link">
      <AtlasIcon name="city" className="size-[18px]" /><span>{t('city.cityLayerActive')}</span>
      <span className="explore-short">{t('explore.compact.city')}</span>
    </Link>}
    {(regime === 'ground' || regime === 'fly') && action('info', 'explorePlaceInfo', 'compass',
      t('explore.placeInfo.toggle'), t('explore.placeInfo.toggleHint'))}
    {skyPossible && action('time', 'exploreTime', 'clock', t('explore.time'), t('explore.timeHint'))}
    {action('repo', 'exploreRepo', 'folder', t('packs.repo.title'), t('packs.repo.openHint'))}
  </div>
}
