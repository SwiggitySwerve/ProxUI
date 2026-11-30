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
  /** The hub holding the expired credential: the new sign-in replaces it there. */
  session: SourceSession;
  card: BuiltInOAuthProviderCard;
  /** The expired credential, by auth index: the hub replaces exactly that file. */
  targetAuthIndex: string;
  /** Each increase is one click on "Sign in again". */
  request: number;
  /** The tab each click opened (by its `request`), until the provider's page is loaded into it. */
  tab: { load: (key: number, url: string) => void; close: (key: number) => void };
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

function PoolSignInDialog({ card, request, tab, targetAuthIndex }: PoolSignInProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const resolvedTheme = useThemeStore((state) => state.resolvedTheme);
  const [open, setOpen] = useState(false);
  const focused = useRef(false);
  const flows = useOAuthFlows({ providerCards: [card], isFocused: () => focused.current });
  const state = flows.states[card.id] ?? {};
  /** The click whose tab the attempt under way settles. */
  const attemptOf = useRef(0);
  /** The credential the attempt under way signs in again. */
  const startedFor = useRef<string | undefined>(undefined);
  const start = () => {
    startedFor.current = targetAuthIndex;
    void flows.startAuth(card.id, targetAuthIndex);
  };

  // Only the flow's own changes load it, and only into its own click's tab.
  useEffect(() => {
    if (state.url) tab.load(attemptOf.current, state.url);
    else if (state.status === 'error') tab.close(attemptOf.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.url, state.status]);

  useEffect(() => {
    focused.current = true;
    setOpen(true);
    attemptOf.current = request;
    // A sign-in still waiting for this credential is shown again; anything else (another
    // credential, failed, finished) starts afresh.
    if (state.status !== 'waiting' || startedFor.current !== targetAuthIndex) start();
    else if (state.url) tab.load(request, state.url);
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
      onStart={start}
      onCancel={() => void flows.cancelAuth(card.id)}
      onCallbackChange={(value) => flows.setCallbackInput(card.id, value)}
      onCallbackSubmit={() => void flows.submitCallback(card.id)}
      anotherAccount={false}
      onViewAuthFiles={() => {
        close();
        navigate('/auth-files');
      }}
      onClose={close}
    />
  );
}
