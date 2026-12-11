import { create } from 'zustand'

interface SettingsDrawerState {
  open: boolean
  /** Section to bring into view when the drawer opens, such as `compute`. */
  section: string | null
  openDrawer: (section?: string) => void
  closeDrawer: () => void
  toggleDrawer: () => void
  clearSection: () => void
}

export const useSettingsDrawerStore = create<SettingsDrawerState>((set) => ({
  open: false,
  section: null,
  openDrawer: (section: string | null = null) => set({ open: true, section }),
  closeDrawer: () => set({ open: false, section: null }),
  toggleDrawer: () => set((s) => ({ open: !s.open, section: null })),
  clearSection: () => set({ section: null }),
}))
