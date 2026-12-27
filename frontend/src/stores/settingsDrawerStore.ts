import { create } from 'zustand'

type DrawerSection = 'compute' | 'models'

interface SettingsDrawerState {
  open: boolean
  /** Section to bring into view when the drawer opens, such as `compute`. */
  section: DrawerSection | null
  openDrawer: (section?: DrawerSection) => void
  closeDrawer: () => void
  toggleDrawer: () => void
}

export const useSettingsDrawerStore = create<SettingsDrawerState>((set) => ({
  open: false,
  section: null,
  openDrawer: (section: DrawerSection | null = null) => set({ open: true, section }),
  closeDrawer: () => set({ open: false, section: null }),
  toggleDrawer: () => set((s) => ({ open: !s.open, section: null })),
}))
