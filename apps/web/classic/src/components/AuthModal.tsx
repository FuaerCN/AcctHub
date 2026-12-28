import { Loader2, X } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { authApi } from '../api/auth.api';
import { ApiRequestError, getAuthScope, getAuthToken, setAuthToken } from '../api/http';
import { enter } from '../api/platform';
import { SocialLoginButtons } from '../features/oauth/SocialLoginButtons';
import { fmt } from '../i18n';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import { useExtensionsI18n } from '../i18n/namespaces/extensions';
import { useRiskControlI18n } from '../i18n/namespaces/risk-control';
import { toast } from '../lib/toast';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../lib/uiHelpers';
import {
  useForgotPasswordMutation,
  useLoginMutation,
  useRegisterMutation,
  useResetPasswordMutation,
} from '../queries/storefront.queries';
import type { BootstrapPayload, UserProfile } from '../types';
import { AuthDemoShortcuts } from './AuthDemoShortcuts';
import { TurnstileWidget } from './TurnstileWidget';

interface AuthModalProps {
  open: boolean;
  bootstrap?: BootstrapPayload | null;
  onClose: () => void;
  onSuccess: (user: UserProfile) => void;
}

export function AuthModal({ open, bootstrap, onClose, onSuccess }: AuthModalProps) {
  const m = useCommonModalsI18n();
  const pc = useExtensionsI18n();
  const rf = useRiskControlI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<'login' | 'register' | 'forgot'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpRequired, setTotpRequired] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const [codeCooldownSec, setCodeCooldownSec] = useState(0);
  const [displayName, setDisplayName] = useState('');
  const [referralCode, setReferralCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const [turnstileReset, setTurnstileReset] = useState(0);
  const mountedRef = useRef(true);
  const authSeqRef = useRef(0);
  const sendCodeSeqRef = useRef(0);
  const closingRef = useRef(false);
  const submitBusyRef = useRef(false);
  const sendCodeBusyRef = useRef(false);

  const loginMutation = useLoginMutation();
  const registerMutation = useRegisterMutation();
  const forgotMutation = useForgotPasswordMutation();
  const resetPasswordMutation = useResetPasswordMutation();
  const sendingCode = forgotMutation.isPending;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      authSeqRef.current += 1;
      sendCodeSeqRef.current += 1;
      submitBusyRef.current = false;
      sendCodeBusyRef.current = false;
      closingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (codeCooldownSec <= 0) return;
    const timer = window.setTimeout(() => setCodeCooldownSec((s) => Math.max(0, s - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [codeCooldownSec]);

  const switchMode = (nextMode: 'login' | 'register' | 'forgot') => {
    if (submitBusyRef.current || loading) return;
    sendCodeSeqRef.current += 1;
    sendCodeBusyRef.current = false;
    setError('');
    setTotpRequired(false);
    setTotpCode('');
    if (nextMode === 'forgot') {
      setPassword('');
    }
    setMode(nextMode);
  };

  useEffect(() => {
    authSeqRef.current += 1;
    sendCodeSeqRef.current += 1;
    sendCodeBusyRef.current = false;
    closingRef.current = false;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      setError('');
      setPassword('');
      setTotpRequired(false);
      setTotpCode('');
      setCodeSent(false);
      setResetCode('');
      setTurnstileToken('');
      setTurnstileReset((n) => n + 1);
      try {
        const sp = new URLSearchParams(window.location.search);
        const urlRef = (sp.get('ref') || '').trim();
        const storedRef = localStorage.getItem('accthub_ref_code') || '';
        const candidate = (urlRef || storedRef).trim().toUpperCase();
        if (candidate) setReferralCode(candidate);
      } catch {
        // 忽略存储异常
      }
      openDialogModal(dialog);
    } else if (!open && dialog.open) {
      void closeDialogSmoothly(dialog);
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    return attachDialogLightDismissFallback(dialog, onClose, () => !submitBusyRef.current);
  }, [onClose]);

  const handleClose = () => {
    if (submitBusyRef.current || closingRef.current) return;
    closingRef.current = true;
    const closeSeq = ++authSeqRef.current;
    void closeDialogSmoothly(dialogRef.current)
      .then(() => {
        if (mountedRef.current && authSeqRef.current === closeSeq) {
          onClose();
        }
      })
      .finally(() => {
        if (authSeqRef.current === closeSeq) {
          closingRef.current = false;
        }
      });
  };

  const handleSendResetCode = async () => {
    const trimmedEmail = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError(m.authEmailErr);
      return;
    }
    if (codeCooldownSec > 0 || sendingCode || sendCodeBusyRef.current) return;
    const reqSeq = ++sendCodeSeqRef.current;
    sendCodeBusyRef.current = true;
    setError('');
    try {
      await forgotMutation.mutateAsync(trimmedEmail);
      if (!mountedRef.current || sendCodeSeqRef.current !== reqSeq) return;
      setCodeSent(true);
      setCodeCooldownSec(60);
      toast.success(rf.authCodeSentToast);
    } catch (err) {
      if (!mountedRef.current || sendCodeSeqRef.current !== reqSeq) return;
      setError(err instanceof Error ? err.message : m.authOpFailed);
    } finally {
      if (sendCodeSeqRef.current === reqSeq) {
        sendCodeBusyRef.current = false;
      }
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitBusyRef.current || loading) return;
    const reqSeq = ++authSeqRef.current;
    submitBusyRef.current = true;
    setError('');
    setLoading(true);
    try {
      if (mode === 'forgot') {
        await resetPasswordMutation.mutateAsync({
          email: email.trim(),
          code: resetCode.trim(),
          new_password: password,
          totp_code: totpCode || undefined,
        });
        if (!mountedRef.current || authSeqRef.current !== reqSeq) return;
        toast.success(rf.authResetSuccessToast);
        setPassword('');
        setResetCode('');
        setTotpCode('');
        setTotpRequired(false);
        setCodeSent(false);
        setMode('login');
        return;
      }
      const priorScope = getAuthScope();
      const priorToken = getAuthToken();
      const res =
        mode === 'login'
          ? await loginMutation.mutateAsync({
              email,
              password,
              turnstile_token: turnstileToken || undefined,
              totp_code: totpCode || undefined,
            })
          : await registerMutation.mutateAsync({
              email,
              password,
              display_name: displayName,
              turnstile_token: turnstileToken || undefined,
              referral_code: affiliateEnabled ? referralCode : undefined,
            });
      if (!mountedRef.current || authSeqRef.current !== reqSeq || getAuthScope() !== priorScope) {
        await authApi.logout(res.token).catch(() => undefined);
        return;
      }
      if (priorToken) await authApi.logout(priorToken).catch(() => undefined);
      if (!mountedRef.current || authSeqRef.current !== reqSeq || getAuthScope() !== priorScope) {
        await authApi.logout(res.token).catch(() => undefined);
        return;
      }
      setAuthToken(res.token);
      onSuccess(res.user);
      submitBusyRef.current = false;
      setLoading(false);
      handleClose();
    } catch (err) {
      if (!mountedRef.current || authSeqRef.current !== reqSeq) return;
      if (err instanceof ApiRequestError && err.code === 'TOTP_REQUIRED') {
        setTotpRequired(true);
      }
      setError(err instanceof Error ? err.message : m.authOpFailed);
      setTurnstileReset((n) => n + 1);
    } finally {
      if (authSeqRef.current === reqSeq) {
        submitBusyRef.current = false;
        if (mountedRef.current) setLoading(false);
      }
    }
  };

  const quickFillDemo = async (role: 'member' | 'agent' | 'admin') => {
    if (submitBusyRef.current) return;
    submitBusyRef.current = true;
    setLoading(true);
    setError('');
    const scope = getAuthScope();
    const seq = ++authSeqRef.current;
    try {
      const result = await enter({ role });
      if (!mountedRef.current || seq !== authSeqRef.current || getAuthScope() !== scope) {
        await authApi.logout(result.token);
        return;
      }
      setAuthToken(result.token);
      onSuccess(result.user);
      handleClose();
    } catch {
      if (mountedRef.current) setError(m.authOpFailed);
    } finally {
      submitBusyRef.current = false;
      if (mountedRef.current) setLoading(false);
    }
  };
  const brandName = bootstrap?.settings?.brand_name || 'AcctHub';
  const welcomeCredit = __ACCTHUB_SANDBOX__ ? (bootstrap?.registration?.welcome_credit ?? 0) : 0;
  const isSubAgentSite = Boolean(bootstrap?.tenant?.isSubAgent);
  const affiliateEnabled = bootstrap?.settings?.affiliate_enabled !== '0';
  const isRealSubDomain = Boolean(isSubAgentSite && bootstrap?.tenant?.resolvedVia !== 'local_subdomain');

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: loading ? 'none' : 'any' } as Record<string, string>)}
      aria-labelledby="auth-dialog-title"
      className="acct-dialog"
    >
      <div className="p-6">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id="auth-dialog-title" className="font-editorial text-2xl font-semibold">
              {mode === 'forgot'
                ? rf.authForgotTitle
                : mode === 'login'
                  ? fmt(m.authLoginTitle, { brand: brandName })
                  : fmt(m.authRegisterTitle, { brand: brandName })}
            </h2>
            <p className="text-xs mt-1" style={{ color: 'var(--ink-secondary)' }}>
              {mode === 'forgot'
                ? rf.authForgotSub
                : mode === 'login'
                  ? m.authLoginSub
                  : __ACCTHUB_SANDBOX__ && welcomeCredit > 0
                    ? fmt(m.authRegisterTrialSub ?? m.authRegisterSub, { amount: welcomeCredit })
                    : m.authRegisterSub}
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={loading}
            className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
            aria-label={m.authCloseAria}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 演示账号快捷填充：在真实白标分站域名下不展示 */}
        {__ACCTHUB_SANDBOX__ && !isRealSubDomain && (
          <AuthDemoShortcuts
            isSubAgentSite={isSubAgentSite}
            tenantSlug={bootstrap?.tenant?.slug}
            dict={m}
            onQuickFill={quickFillDemo}
          />
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          {mode === 'register' && (
            <div>
              <label htmlFor="auth-name" className="block text-xs font-medium mb-1">
                {m.authDisplayNameLabel}
              </label>
              <span
                id="auth-name-hint"
                className="block text-[11px] mb-1"
                style={{ color: 'var(--ink-muted)' }}
              >
                {m.authDisplayNameHint}
              </span>
              <input
                id="auth-name"
                type="text"
                required
                minLength={2}
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                aria-describedby="auth-name-hint"
                data-error="auth-name-err"
                placeholder={m.authDisplayNamePlaceholder}
                className="acct-input"
              />
              <div id="auth-name-err" className="acct-field-error">
                <span role="img" aria-label={m.authDisplayNameErr}>
                  !
                </span>{' '}
                {m.authDisplayNameErr}
              </div>
            </div>
          )}

          {mode === 'register' && affiliateEnabled && (
            <div>
              <label htmlFor="auth-ref-code" className="block text-xs font-medium mb-1">
                {m.authRefCodeLabel}
              </label>
              <input
                id="auth-ref-code"
                type="text"
                value={referralCode}
                onChange={(e) => setReferralCode(e.target.value.toUpperCase())}
                placeholder={m.authRefCodePlaceholder}
                className="acct-input font-mono-num text-xs"
              />
            </div>
          )}

          <div>
            <label htmlFor="auth-email" className="block text-xs font-medium mb-1">
              {m.authEmailLabel}
            </label>
            <span
              id="auth-email-hint"
              className="block text-[11px] mb-1"
              style={{ color: 'var(--ink-muted)' }}
            >
              {m.authEmailHint}
            </span>
            <input
              id="auth-email"
              type="email"
              required
              autoComplete="email"
              autoFocus
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              aria-describedby="auth-email-hint"
              data-error="auth-email-err"
              placeholder="name@example.com"
              className="acct-input"
            />
            <div id="auth-email-err" className="acct-field-error">
              <span role="img" aria-label={m.authEmailErr}>
                !
              </span>{' '}
              {m.authEmailErr}
            </div>
          </div>

          {mode === 'forgot' && (
            <div className="space-y-2">
              <label htmlFor="auth-reset-code" className="block text-xs font-medium">
                {rf.authCodeLabel}
              </label>
              <div className="flex gap-2">
                <input
                  id="auth-reset-code"
                  type="text"
                  required
                  pattern="\d{6}"
                  maxLength={6}
                  value={resetCode}
                  onChange={(e) => setResetCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder={rf.authCodeLabel}
                  className="acct-input font-mono-num flex-1"
                />
                <button
                  type="button"
                  disabled={sendingCode || codeCooldownSec > 0 || !email.trim()}
                  onClick={() => void handleSendResetCode()}
                  className="px-3.5 py-2 rounded-xl border text-xs font-semibold cursor-pointer whitespace-nowrap disabled:opacity-50"
                  style={{
                    borderColor: 'var(--accent)',
                    color: 'var(--accent)',
                    backgroundColor: 'var(--accent-soft)',
                  }}
                >
                  {sendingCode ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : codeCooldownSec > 0 ? (
                    fmt(m.authSendCodeCooldown, { sec: codeCooldownSec })
                  ) : (
                    rf.authSendCodeBtn
                  )}
                </button>
              </div>
              {codeSent && (
                <div className="text-[11px] font-medium" style={{ color: 'var(--success)' }}>
                  {rf.authCodeSentToast}
                </div>
              )}
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1">
              <label htmlFor="auth-password" className="block text-xs font-medium">
                {mode === 'forgot' ? rf.authNewPwdLabel : m.authPassLabel}
              </label>
              {mode === 'login' && (
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => switchMode('forgot')}
                  className="text-[11px] font-medium underline cursor-pointer disabled:opacity-50"
                  style={{ color: 'var(--accent)' }}
                >
                  {rf.authForgotLink}
                </button>
              )}
            </div>
            <span
              id="auth-pass-hint"
              className="block text-[11px] mb-1"
              style={{ color: 'var(--ink-muted)' }}
            >
              {mode === 'forgot' ? m.authPassHint8 : m.authPassHint}
            </span>
            <input
              id="auth-password"
              type="password"
              required
              minLength={mode === 'forgot' ? 8 : 6}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-describedby="auth-pass-hint"
              data-error="auth-pass-err"
              placeholder={mode === 'forgot' ? '••••••••' : '••••••'}
              className="acct-input"
            />
            <div id="auth-pass-err" className="acct-field-error">
              <span role="img" aria-label={mode === 'forgot' ? m.authPassErr8 : m.authPassErr}>
                !
              </span>{' '}
              {mode === 'forgot' ? m.authPassErr8 : m.authPassErr}
            </div>
          </div>

          {(mode === 'login' || mode === 'forgot') && totpRequired && (
            <div
              className="p-3.5 rounded-xl border space-y-2"
              style={{ borderColor: 'var(--accent)', backgroundColor: 'var(--accent-soft)' }}
            >
              <label
                htmlFor="auth-totp-code"
                className="block text-xs font-semibold"
                style={{ color: 'var(--accent)' }}
              >
                {pc.authTotpPromptTitle}
              </label>
              <p className="text-[11px]" style={{ color: 'var(--ink-secondary)' }}>
                {pc.authTotpPromptDesc}
              </p>
              <input
                id="auth-totp-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                required
                pattern="\d{6}"
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder={pc.authTotpPlaceholder}
                className="acct-input font-mono-num text-center tracking-widest"
              />
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="p-3 rounded-xl text-xs font-medium"
              style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
            >
              {error}
            </div>
          )}

          {open && mode !== 'forgot' && (
            <TurnstileWidget
              enabled={bootstrap?.security?.turnstile_enabled}
              siteKey={bootstrap?.security?.turnstile_site_key}
              action={mode}
              resetSignal={turnstileReset}
              onToken={setTurnstileToken}
            />
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full py-2.5 rounded-xl text-sm font-medium cursor-pointer inline-flex items-center justify-center gap-2"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {loading && <Loader2 className="w-4 h-4 animate-spin" />}
            {mode === 'forgot'
              ? rf.authResetSubmitBtn
              : mode === 'login'
                ? m.authLoginBtn
                : m.authRegisterBtn}
          </button>
        </form>

        {mode !== 'forgot' && (
          <SocialLoginButtons
            providers={bootstrap?.oauth_providers}
            referralCode={affiliateEnabled ? referralCode : undefined}
            onError={setError}
          />
        )}

        <div
          className="mt-4 pt-4 border-t text-center text-xs"
          style={{ borderColor: 'var(--border-color)', color: 'var(--ink-secondary)' }}
        >
          {mode === 'login' && <>{m.authNoAccount} </>}
          {mode === 'register' && <>{m.authHasAccount} </>}
          <button
            type="button"
            disabled={loading}
            onClick={() => switchMode(mode === 'login' ? 'register' : 'login')}
            className="font-semibold underline underline-offset-2 cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--accent)' }}
          >
            {mode === 'forgot' ? rf.authBackToLogin : mode === 'login' ? m.authGoRegister : m.authGoLogin}
          </button>
        </div>
      </div>
    </dialog>
  );
}
