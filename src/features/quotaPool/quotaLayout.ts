import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_VIEW_STATE, type QuotaLayout } from './model/viewState';

/** The layout this browser used last; the address can name another one for a shared link. */
export const useQuotaLayout = create<{
  layout: QuotaLayout;
  setLayout: (layout: QuotaLayout) => void;
}>()(
  persist(
    (set) => ({ layout: DEFAULT_VIEW_STATE.layout, setLayout: (layout) => set({ layout }) }),
    { name: 'prox-quota-layout' }
  )
);
