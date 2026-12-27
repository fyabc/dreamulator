import { useEffect, useState, type MouseEvent } from 'react'
import { inspectorLayout, readInspectorPreference, type InspectorPreference } from './inspectorLayout'

const LEFT_KEY = 'dreamulator-map-left-panel'
const RIGHT_KEY = 'dreamulator-map-right-panel'

function read(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}

export function useInspectorPreference() {
  const [preference, setPreference] = useState(() => readInspectorPreference(read(RIGHT_KEY)))
  const setInspector = (mode: InspectorPreference) => {
    setPreference(mode)
    try { localStorage.setItem(RIGHT_KEY, mode === 'collapsed' ? '1' : mode) } catch { return }
  }

  return { preference, setInspector }
}

export function useMapPanelCollapse(hasSelection: boolean, hasReadings: boolean,
  { preference, setInspector }: ReturnType<typeof useInspectorPreference>) {
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState(() => read(LEFT_KEY) === '1')
  // Anchor the floating card away from picks near the right edge. Hovering
  // or dragging must never reposition a card the user is reading.
  const [floatLeft, setFloatLeft] = useState(false)
  const placeInspector = (event: MouseEvent<HTMLDivElement>) => {
    if (preference !== 'auto' || hasReadings) return
    if (hasSelection && event.detail < 2 && !event.ctrlKey && !event.metaKey && !navigator.maxTouchPoints) return
    const bounds = event.currentTarget.getBoundingClientRect()
    setFloatLeft(event.clientX > bounds.left + bounds.width * 2 / 3)
  }
  useEffect(() => {
    try { localStorage.setItem(LEFT_KEY, leftPanelCollapsed ? '1' : '0') } catch { return }
  }, [leftPanelCollapsed])

  return {
    leftPanelCollapsed,
    setLeftPanelCollapsed,
    placeInspector,
    inspector: {
      floatLeft,
      layout: inspectorLayout(preference, hasSelection, hasReadings),
      pinned: preference === 'pinned',
      pin: () => setInspector('pinned'),
      unpin: () => setInspector('auto'),
      collapse: () => setInspector('collapsed'),
    },
  }
}
