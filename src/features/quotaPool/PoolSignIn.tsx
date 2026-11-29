import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { SourceDestination } from '@/components/sources/SelectedSourceBoundary';
import { OAuthFlowDialog } from '@/features/oauth/components/OAuthFlowDialog';
import { useOAuthFlows } from '@/features/oauth/hooks/useOAuthFlows';
import {
  resolveThemedIcon,
  supportsManualCallback,
  type BuiltInOAuthProviderCard,
} from '@/features/oauth/providers';
import type { SourceSession } from '@/services/api/sourceSession';
import { useThemeStore } from '@/stores';

interface PoolSignInProps {
  /** The pool's own hub: the expired credential lives there, so the new sign-in is saved there. */
  session: SourceSession;
  card: BuiltInOAuthProviderCard;
  /** Each increase is one click on "Sign in again". */
  request: number;
  /** Hands over the tab that click opened (null when the browser blocked it or it was taken). */
  takeTab: () => Window | null;
}

/**
 * "Sign in again" on a pool card: the provider's sign-in page opens in the tab the click opened,
 * and its dialog (status, callback URL, the link again if the tab was blocked) on this page. The
 * card keeps it mounted once opened, so a sign-in that clears the expired account still shows its
 * result.
 */
export function PoolSignIn(props: PoolSignInProps) {
  return (
    <SourceDestination session={props.session}>
      <PoolSignInDialog {...props} />
    </SourceDestination>
  );
}

function PoolSignInDialog({ card, request, takeTab }: PoolSignInProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const [open, setOpen] = useState(false);
  const focused = useRef(false);
  const flows = useOAuthFlows({ providerCards: [card], isFocused: () => focused.current });
  const state = flows.states[card.id] ?? {};
  /** The click's tab, until the provider's sign-in page is loaded into it. */
  const tab = useRef<Window | null>(null);
  const loadInTab = (url: string) => {
    if (tab.current && !tab.current.closed) tab.current.location.href = url;
    tab.current = null;
  };

  // Declared first, so a click's own render never hands its new tab an older attempt's link.
  useEffect(() => {
    if (state.url) loadInTab(state.url);
    else if (state.status === 'error') {
      tab.current?.close();
      tab.current = null;
    }
  }, [state.url, state.status]);

  useEffect(() => {
    focused.current = true;
    setOpen(true);
    const opened = takeTab();
    if (opened) {
      // A blank tab from an earlier click that never got a link is not left behind.
      tab.current?.close();
      tab.current = opened;
    }
    // A sign-in still waiting is shown again; anything else (failed, finished) starts afresh.
    if (state.status !== 'waiting') void flows.startAuth(card.id);
    else if (state.url) loadInTab(state.url);
    // Only a new click opens it; the flow's own updates must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  const close = () => {
    flows.dismissSuccess(card.id);
    focused.current = false;
    setOpen(false);
  };

  return (
    <OAuthFlowDialog
      open={open}
      providerId={card.id}
      heading={{
        title: t(card.titleKey),
        caption: [
          card.domain,
          t(card.flow === 'device' ? 'auth_login.method_device' : 'auth_login.method_browser'),
        ]
          .filter(Boolean)
          .join(' · '),
        icon: resolveThemedIcon(card.icon, resolvedTheme),
      }}
      state={state}
      text={(suffix) => flows.providerText(card.id, suffix)}
      supportsCallback={supportsManualCallback(card)}
      signInNote={card.signInNoteKey ? t(card.signInNoteKey) : undefined}
      onStart={() => void flows.startAuth(card.id)}
      onCancel={() => void flows.cancelAuth(card.id)}
      onCallbackChange={(value) => flows.setCallbackInput(card.id, value)}
      onCallbackSubmit={() => void flows.submitCallback(card.id)}
      onViewAuthFiles={() => navigate('/auth-files')}
      onClose={close}
    />
  );
}
