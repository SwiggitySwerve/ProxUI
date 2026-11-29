import { useCallback, useEffect, useRef } from 'react';

/** Only a web page: anything else (e.g. a script URL) would run as this page in the blank tab. */
const isWebUrl = (url: string) => {
  try {
    const { protocol } = new URL(url);
    return protocol === 'https:' || protocol === 'http:';
  } catch {
    return false;
  }
};

/**
 * A tab opened by a click before the page it is for is known (a browser only allows a new tab
 * from the click itself). It stays out of React state: once loaded it is a cross-origin window.
 * Each tab is bound to the click (`key`) that opened it, so an older attempt never settles a newer
 * click's tab. A tab still blank is closed when `scope` changes (e.g. the hub session it was for)
 * or on unmount.
 */
export function usePendingTab(scope: unknown) {
  const tab = useRef<{ key: number; window: Window | null } | null>(null);
  const closeAny = useCallback(() => {
    tab.current?.window?.close();
    tab.current = null;
  }, []);
  useEffect(() => closeAny, [scope, closeAny]);
  /** The pending tab, handed over once, if it belongs to the click `key`. */
  const take = (key: number) => {
    if (tab.current?.key !== key) return null;
    const pending = tab.current.window;
    tab.current = null;
    return pending && !pending.closed ? pending : null;
  };
  return {
    open: (key: number) => {
      closeAny();
      const opened = window.open('', '_blank');
      // Cut the opener, so the page loaded into it cannot reach this one.
      if (opened) opened.opener = null;
      tab.current = { key, window: opened };
    },
    load: (key: number, url: string) => {
      const pending = take(key);
      if (pending && isWebUrl(url)) pending.location.href = url;
      else pending?.close();
    },
    close: (key: number) => take(key)?.close(),
  };
}
