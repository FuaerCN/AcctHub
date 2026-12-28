/** 同店代理跨域工作台。浏览器仅在 URL 片段中短暂持有票据。 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { authApi } from '../api/auth.api';
import { getAuthToken, setAuthToken } from '../api/http';
import { leave } from '../api/platform';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import type { UserProfile } from '../types';

async function processRedirect() {
  const url = new URL(window.location.href);
  const ticket = new URLSearchParams(url.hash.slice(1)).get('ticket');
  const challenge = url.searchParams.get('challenge');
  if (ticket) {
    history.replaceState(history.state, '', url.pathname);
    return authApi.exchangeSso(ticket);
  }
  if (challenge || url.searchParams.get('prepare') === '1') {
    const { redirect_url } = challenge
      ? await authApi.issueSso('/agent', challenge)
      : await authApi.prepareSso();
    if (!redirect_url.startsWith('https://')) throw new Error('INVALID');
    location.replace(redirect_url);
    return null;
  }
  throw new Error('INVALID');
}

export function SsoCallbackPage({ onSuccess }: { onSuccess: (user: UserProfile) => void }) {
  const m = useCommonModalsI18n();
  const navigate = useNavigate();
  const request = useRef<ReturnType<typeof processRedirect> | null>(null);
  const previous = useRef(getAuthToken());
  const [error, setError] = useState<string | null>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  useEffect(() => {
    let cancelled = false;
    request.current ??= processRedirect();
    void request.current
      .then(async (res) => {
        if (cancelled || !res) return;
        if (getAuthToken() !== previous.current) {
          await leave(res.token);
          throw new Error('STALE');
        }
        setAuthToken(res.token);
        onSuccessRef.current(res.user);
        navigate('/agent', { replace: true });
      })
      .catch(() => {
        if (!cancelled) setError(m.ssoFailedFallback);
      });
    return () => {
      cancelled = true;
    };
  }, [m.ssoFailedFallback, navigate]);

  return (
    <div className="max-w-md mx-auto px-4 py-24 text-center">
      {error ? (
        <div
          className="rounded-2xl border p-6 space-y-3"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-color)' }}
        >
          <div className="text-base font-semibold" style={{ color: 'var(--danger)' }}>
            {m.ssoFailedTitle}
          </div>
          <p className="text-xs" style={{ color: 'var(--ink-secondary)' }}>
            {error}
          </p>
          <button
            type="button"
            onClick={() => navigate('/', { replace: true })}
            className="px-4 py-2 rounded-full text-xs font-medium text-white cursor-pointer"
            style={{ background: 'var(--accent)' }}
          >
            {m.ssoBackStoreBtn}
          </button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-xs" style={{ color: 'var(--ink-muted)' }}>
          <div
            className="w-6 h-6 rounded-full border-2 border-t-transparent animate-spin"
            style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
          />
          <span>{m.ssoSigningInHint}</span>
        </div>
      )}
    </div>
  );
}
