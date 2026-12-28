/** OIDC 回调只从同源 HttpOnly Cookie 核销，不从 URL 读取令牌。 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { getAuthToken, setAuthToken } from '../api/http';
import { oauthApi } from '../api/oauth.api';
import { leave } from '../api/platform';
import { useExtensionsI18n } from '../i18n/namespaces/extensions';
import { useOAuthI18n } from '../i18n/namespaces/oauth';
import { toast } from '../lib/toast';
import { sanitizeSafeRedirectPath } from '../lib/uiHelpers';
import type { UserProfile } from '../types';

export function OAuthCallbackPage({ onSuccess }: { onSuccess: (user: UserProfile) => void }) {
  const oa = useOAuthI18n();
  const pc = useExtensionsI18n();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const result = params.get('oidc');
  const [error, setError] = useState(false);
  const [factor, setFactor] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState<{ code?: string }>({});
  const active = useRef<ReturnType<typeof oauthApi.complete> | null>(null);
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;
  useEffect(() => {
    let cancelled = false;
    const previous = getAuthToken();
    const key = 'accthub.oidc.return';
    async function finish() {
      if (__ACCTHUB_SANDBOX__) throw new Error('UNAVAILABLE');
      if (result === 'linked') {
        const { bindings } = await oauthApi.listMyBindings();
        if (cancelled) return;
        if (!bindings.length || !previous || getAuthToken() !== previous) throw new Error('INVALID');
        sessionStorage.removeItem(key);
        toast.success(oa.callbackBindSuccess);
        navigate('/account/security', { replace: true });
        return;
      }
      if (result !== 'continue') throw new Error('INVALID');
      active.current ??= oauthApi.complete(attempt.code);
      const res = await active.current;
      if (cancelled) return;
      if ('factorRequired' in res) {
        setFactor(true);
        return;
      }
      if (getAuthToken() !== previous) {
        await leave(res.token);
        throw new Error('STALE');
      }
      const target = sanitizeSafeRedirectPath(sessionStorage.getItem(key) ?? '/', '/');
      sessionStorage.removeItem(key);
      setAuthToken(res.token);
      onSuccessRef.current(res.user);
      toast.success(oa.callbackLoginSuccess);
      navigate(target, { replace: true });
    }
    void finish()
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [result, attempt, navigate, oa.callbackBindSuccess, oa.callbackLoginSuccess]);
  return (
    <div className="max-w-md mx-auto px-4 py-24 text-center">
      {factor ? (
        <form
          className="paper-card rounded-2xl p-6 space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy) return;
            active.current = null;
            setError(false);
            setBusy(true);
            setAttempt({ code: code.trim() });
            setCode('');
          }}
        >
          <label className="text-xs font-semibold">
            {pc.authTotpPromptDesc}
            <input
              className="acct-input mt-3"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              autoComplete="one-time-code"
              pattern="(?:[0-9]{6}|[a-fA-F0-9]{32})"
              maxLength={32}
              required
            />
          </label>
          {error && (
            <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
              {oa.callbackFailedTitle}
            </p>
          )}
          <button
            type="submit"
            className="rounded-xl px-4 py-2 text-xs text-white cursor-pointer"
            style={{ background: 'var(--accent)' }}
            disabled={busy}
          >
            {pc.authTotpPromptTitle}
          </button>
        </form>
      ) : error ? (
        <div
          className="rounded-2xl border p-6 space-y-3"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border-color)' }}
        >
          <div className="text-base font-semibold" style={{ color: 'var(--danger)' }}>
            {oa.callbackFailedTitle}
          </div>
          <p className="text-xs" style={{ color: 'var(--ink-secondary)' }}>
            {oa.startFailed}
          </p>
          <button
            type="button"
            onClick={() => navigate('/', { replace: true })}
            className="px-4 py-2 rounded-full text-xs font-medium text-white cursor-pointer"
            style={{ background: 'var(--accent)' }}
          >
            {oa.callbackBackHome}
          </button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 text-xs" style={{ color: 'var(--ink-muted)' }}>
          <div
            className="w-6 h-6 rounded-full border-2 border-t-transparent animate-spin"
            style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
          />
          <span>{oa.callbackProcessing}</span>
        </div>
      )}
    </div>
  );
}
