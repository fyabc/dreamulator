import { useEffect, useState } from 'react'

const LEFT_KEY = 'dreamulator-map-left-panel'
const RIGHT_KEY = 'dreamulator-map-right-panel'

export function useMapPanelCollapse() {
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useState(
    () => localStorage.getItem(LEFT_KEY) === '1',
  )
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(
    () => localStorage.getItem(RIGHT_KEY) === '1',
  )

  useEffect(() => {
    try { localStorage.setItem(LEFT_KEY, leftPanelCollapsed ? '1' : '0') } catch { return }
  }, [leftPanelCollapsed])

  useEffect(() => {
    try { localStorage.setItem(RIGHT_KEY, rightPanelCollapsed ? '1' : '0') } catch { return }
  }, [rightPanelCollapsed])

  return {
    leftPanelCollapsed,
    setLeftPanelCollapsed,
    rightPanelCollapsed,
    setRightPanelCollapsed,
  }
}
