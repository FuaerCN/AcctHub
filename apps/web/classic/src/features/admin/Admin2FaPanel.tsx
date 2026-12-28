import { KeyRound, Loader2, ShieldCheck, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { useExtensionsI18n } from '../../i18n/namespaces/extensions';
import {
  useAdmin2FaStatusQuery,
  useDisableAdmin2FaMutation,
  useEnableAdmin2FaMutation,
  useSetupAdmin2FaMutation,
} from '../../queries/extensions.queries';

export function Admin2FaPanel({ showToast }: { showToast: (msg: string) => void }) {
  const pc = useExtensionsI18n();
  const statusQuery = useAdmin2FaStatusQuery();
  const setupMutation = useSetupAdmin2FaMutation();
  const enableMutation = useEnableAdmin2FaMutation();
  const disableMutation = useDisableAdmin2FaMutation();
  const [setupData, setSetupData] = useState<{ secret: string; otpauth_url: string } | null>(null);
  const [password, setPassword] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const [code, setCode] = useState('');
  const [error, setError] = useState('');

  const busy = setupMutation.isPending || enableMutation.isPending || disableMutation.isPending;
  const enabled = Boolean(statusQuery.data?.enabled);

  const handleStartSetup = async () => {
    if (busy) return;
    setError('');
    try {
      const res = await setupMutation.mutateAsync(password);
      setSetupData({ secret: res.secret, otpauth_url: res.otpauth_url });
    } catch {
      setError(pc.factorError);
    } finally {
      setPassword('');
      setupMutation.reset();
    }
  };

  const handleEnable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupData || busy) return;
    setError('');
    try {
      const result = await enableMutation.mutateAsync(code.trim());
      setCodes(result.codes);
      setSetupData(null);
      setCode('');
      showToast(pc.admin2FaEnabledToast);
    } catch {
      setError(pc.factorError);
    } finally {
      setPassword('');
      enableMutation.reset();
    }
  };

  const handleDisable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setError('');
    try {
      await disableMutation.mutateAsync({ password, code: code.trim() });
      setCodes([]);
      setCode('');
      showToast(pc.admin2FaDisabledToast);
    } catch {
      setError(pc.factorError);
    } finally {
      setPassword('');
      disableMutation.reset();
    }
  };

  if (statusQuery.isLoading) {
    return (
      <div className="paper-card rounded-2xl p-8 flex justify-center">
        <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
      </div>
    );
  }

  return (
    <div className="paper-card rounded-2xl p-6 space-y-5">
      <div>
        <h2 className="font-editorial text-xl font-semibold flex items-center gap-2">
          <KeyRound className="w-4 h-4" style={{ color: 'var(--accent)' }} />
          {pc.admin2FaTitle}
        </h2>
        <p className="text-xs mt-1" style={{ color: 'var(--ink-muted)' }}>
          {pc.admin2FaDesc}
        </p>
      </div>

      <div
        className="rounded-xl border p-4 flex items-center gap-3 text-xs font-semibold"
        style={{
          borderColor: enabled ? 'var(--success)' : 'var(--warning)',
          backgroundColor: enabled ? 'var(--success-soft)' : 'var(--warning-soft)',
          color: enabled ? 'var(--success)' : 'var(--warning)',
        }}
      >
        {enabled ? <ShieldCheck className="w-4 h-4 shrink-0" /> : <ShieldOff className="w-4 h-4 shrink-0" />}
        <span>{enabled ? pc.admin2FaStatusOn : pc.admin2FaStatusOff}</span>
      </div>

      {error && (
        <div
          className="p-3 rounded-xl text-xs font-medium"
          style={{ backgroundColor: 'var(--danger-soft)', color: 'var(--danger)' }}
        >
          {error}
        </div>
      )}

      {codes.length > 0 && (
        <section className="rounded-xl border p-4 space-y-3" style={{ borderColor: 'var(--border-color)' }}>
          <p className="text-xs">{pc.factorRecovery}</p>
          <pre className="font-mono-num text-xs overflow-x-auto">{codes.join('\n')}</pre>
          <button
            type="button"
            className="cursor-pointer text-xs font-semibold"
            style={{ color: 'var(--accent)' }}
            onClick={() => setCodes([])}
          >
            {pc.factorSaved}
          </button>
        </section>
      )}
      {!statusQuery.data?.available ? (
        <p role="alert" className="text-xs">
          {pc.factorUnavailable}
        </p>
      ) : (
        <>
          {!setupData && (
            <label className="block max-w-sm text-xs font-semibold">
              {pc.factorPassword}
              <input
                className="acct-input mt-1"
                type="password"
                minLength={12}
                maxLength={128}
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.currentTarget.value)}
                disabled={busy}
              />
            </label>
          )}
          {!enabled ? (
            !setupData ? (
              <button
                type="button"
                disabled={busy || password.length < 12}
                onClick={() => void handleStartSetup()}
                className="px-5 py-2.5 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center gap-2"
                style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
              >
                {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {pc.admin2FaStartSetupBtn}
              </button>
            ) : (
              <form onSubmit={handleEnable} className="space-y-4 max-w-lg">
                <div>
                  <div className="text-xs font-semibold mb-1">{pc.admin2FaSecretLabel}</div>
                  <input
                    type="text"
                    readOnly
                    aria-label={pc.admin2FaSecretLabel}
                    value={setupData.secret}
                    className="acct-input font-mono-num text-xs"
                  />
                </div>
                <div>
                  <div className="text-xs font-semibold mb-1">{pc.admin2FaOtpUriLabel}</div>
                  <input
                    type="text"
                    readOnly
                    aria-label={pc.admin2FaOtpUriLabel}
                    value={setupData.otpauth_url}
                    className="acct-input font-mono-num text-[11px]"
                  />
                </div>
                <div>
                  <div className="text-xs font-semibold mb-1">{pc.admin2FaCodeLabel}</div>
                  <input
                    type="text"
                    required
                    aria-label={pc.admin2FaCodeLabel}
                    pattern="\d{6}"
                    maxLength={6}
                    value={code}
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    placeholder="000000"
                    className="acct-input font-mono-num text-sm tracking-widest"
                  />
                </div>
                <button
                  type="submit"
                  disabled={busy || code.length !== 6}
                  className="px-5 py-2.5 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
                >
                  {pc.admin2FaEnableBtn}
                </button>
              </form>
            )
          ) : (
            <form onSubmit={handleDisable} className="space-y-3 max-w-sm">
              <div>
                <div className="text-xs font-semibold mb-1">{pc.authTotpPlaceholder}</div>
                <input
                  type="text"
                  required
                  aria-label={pc.authTotpPlaceholder}
                  pattern="(?:\d{6}|[a-fA-F0-9]{32})"
                  maxLength={32}
                  value={code}
                  onChange={(e) => setCode(e.target.value.trim())}
                  placeholder="000000"
                  className="acct-input font-mono-num text-sm tracking-widest"
                />
              </div>
              <button
                type="submit"
                disabled={busy || password.length < 12 || ![6, 32].includes(code.length)}
                className="px-4 py-2 rounded-xl border text-xs font-semibold cursor-pointer disabled:opacity-50"
                style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
              >
                {pc.admin2FaDisableBtn}
              </button>
            </form>
          )}
        </>
      )}
    </div>
  );
}
