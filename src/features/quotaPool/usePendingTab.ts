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
 * A tab still blank is closed when `scope` changes (e.g. the hub session it was for) or on unmount.
 */
export function usePendingTab(scope: unknown) {
  const tab = useRef<Window | null>(null);
  const close = useCallback(() => {
    tab.current?.close();
    tab.current = null;
  }, []);
  useEffect(() => close, [scope, close]);
  return {
    open: () => {
      close();
      const opened = window.open('', '_blank');
      // Cut the opener, so the page loaded into it cannot reach this one.
      if (opened) opened.opener = null;
      tab.current = opened;
    },
    load: (url: string) => {
      const pending = tab.current;
      tab.current = null;
      if (!pending || pending.closed) return;
      if (isWebUrl(url)) pending.location.href = url;
      else pending.close();
    },
    close,
  };
}
