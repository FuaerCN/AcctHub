/**
 * 会员中心账户安全、昵称与活跃会话 Tab
 */

import { useMutation } from '@tanstack/react-query';
import { Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { accountApi } from '../../api/account.api';
import { ApiRequestError } from '../../api/http';
import { useAccountI18n } from '../../i18n/namespaces/account';
import {
  useAccountSecurityQuery,
  useUpdatePasswordMutation,
  useUpdateProfileMutation,
} from '../../queries/account.queries';
import { useAuthActions, useAuthScope } from '../../queries/storefront.queries';
import type { UserProfile } from '../../types';
import { AccountOAuthBindingsCard } from '../oauth/AccountOAuthBindingsCard';

interface AccountSecurityTabProps {
  user: UserProfile;
  onRefreshUser: () => void;
  onToast: (msg: string) => void;
  onError: (msg: string) => void;
}

export function AccountSecurityTab({ user, onRefreshUser, onToast, onError }: AccountSecurityTabProps) {
  const acc = useAccountI18n();
  const { clearSession } = useAuthActions(useAuthScope());
  const securityQuery = useAccountSecurityQuery(true);
  const updateProfileMutation = useUpdateProfileMutation();
  const updatePasswordMutation = useUpdatePasswordMutation();
  const [displayName, setDisplayName] = useState(user.display_name || '');
  const [curPwd, setCurPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [totpRequired, setTotpRequired] = useState(false);
  const needsTotp = Boolean(securityQuery.data?.totp_enabled) || totpRequired;
  const secSaving = updateProfileMutation.isPending || updatePasswordMutation.isPending;

  useEffect(() => {
    if (securityQuery.data?.display_name) {
      setDisplayName(securityQuery.data.display_name);
    }
  }, [securityQuery.data?.display_name]);

  const sessions = securityQuery.data?.sessions ?? [];
  const revoke = useMutation({
    mutationFn: accountApi.revoke,
    onSuccess: async () => {
      await securityQuery.refetch();
    },
    onError: () => onError(acc.secProfileFailErr),
  });

  return (
    <div className="space-y-5">
      <h1 className="font-editorial text-2xl sm:text-3xl font-semibold">{acc.secTitle}</h1>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            onError('');
            try {
              await updateProfileMutation.mutateAsync(displayName);
              onRefreshUser();
              onToast(acc.secProfileToast);
            } catch (err) {
              onError(err instanceof Error ? err.message : acc.secProfileFailErr);
            }
          }}
          className="paper-card rounded-2xl p-6 space-y-4"
        >
          <h2 className="font-editorial text-lg font-semibold">{acc.secProfileHeading}</h2>
          <div>
            <label htmlFor="sec-email" className="block text-xs font-semibold mb-1">
              {acc.secEmailLabel}
            </label>
            <input
              id="sec-email"
              type="text"
              disabled
              value={user.email}
              className="acct-input opacity-70 font-mono-num"
            />
          </div>
          <div>
            <label htmlFor="sec-nickname" className="block text-xs font-semibold mb-1">
              {acc.secNicknameLabel}
            </label>
            <input
              id="sec-nickname"
              type="text"
              required
              minLength={2}
              maxLength={32}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="acct-input"
            />
          </div>
          <button
            type="submit"
            disabled={secSaving}
            className="px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {acc.secSaveNicknameBtn}
          </button>
        </form>

        <form
          onSubmit={async (e) => {
            e.preventDefault();
            onError('');
            try {
              await updatePasswordMutation.mutateAsync({
                current_password: curPwd,
                new_password: newPwd,
                ...(totpCode ? { totp_code: totpCode } : {}),
              });
              setCurPwd('');
              setNewPwd('');
              setTotpCode('');
              setTotpRequired(false);
              onToast(acc.secPwdToast);
              clearSession();
            } catch (err) {
              if (err instanceof ApiRequestError && err.code === 'TOTP_REQUIRED') {
                setTotpRequired(true);
              }
              onError(err instanceof Error ? err.message : acc.secPwdFailErr);
            }
          }}
          className="paper-card rounded-2xl p-6 space-y-4"
        >
          <h2 className="font-editorial text-lg font-semibold flex items-center gap-1.5">
            <Lock className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            {acc.secPwdHeading}
          </h2>
          <div>
            <label htmlFor="sec-cur-pwd" className="block text-xs font-semibold mb-1">
              {acc.secCurPwdLabel}
            </label>
            <input
              id="sec-cur-pwd"
              type="password"
              autoComplete="current-password"
              minLength={12}
              maxLength={128}
              required
              value={curPwd}
              onChange={(e) => setCurPwd(e.target.value)}
              className="acct-input"
            />
          </div>
          <div>
            <label htmlFor="sec-new-pwd" className="block text-xs font-semibold mb-1">
              {acc.secNewPwdLabel}
            </label>
            <input
              id="sec-new-pwd"
              type="password"
              required
              minLength={12}
              maxLength={128}
              autoComplete="new-password"
              value={newPwd}
              onChange={(e) => setNewPwd(e.target.value)}
              className="acct-input"
            />
          </div>
          {needsTotp && (
            <div>
              <label htmlFor="sec-totp-code" className="block text-xs font-semibold mb-1">
                {acc.secTotpCodeLabel}
              </label>
              <input
                id="sec-totp-code"
                type="text"
                autoComplete="one-time-code"
                required
                pattern="(?:\d{6}|[a-fA-F0-9]{32})"
                maxLength={32}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.trim())}
                placeholder={acc.secTotpCodePlaceholder}
                className="acct-input font-mono-num tracking-widest"
              />
            </div>
          )}
          <button
            type="submit"
            disabled={secSaving}
            className="px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {acc.secChangePwdBtn}
          </button>
        </form>
      </div>

      <AccountOAuthBindingsCard onToast={onToast} onError={onError} />

      <div className="paper-card rounded-2xl p-6 space-y-3">
        <h2 className="font-editorial text-lg font-semibold">{acc.secLogsHeading}</h2>
        {sessions.length === 0 ? (
          <p className="text-xs py-4" style={{ color: 'var(--ink-muted)' }}>
            {acc.secLogsEmpty}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead>
                <tr
                  className="border-b"
                  style={{ borderColor: 'var(--border-color)', color: 'var(--ink-muted)' }}
                >
                  <th className="py-2 pr-4">{acc.secLogColTime}</th>
                  <th className="py-2 pr-4">{acc.secExpires}</th>
                  <th className="py-2">{acc.secAction}</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map((log) => (
                  <tr
                    key={log.id}
                    className="border-b last:border-b-0"
                    style={{ borderColor: 'var(--border-color)' }}
                  >
                    <td className="py-2 pr-4 font-mono-num whitespace-nowrap">
                      {log.issued.toLocaleString()}
                    </td>
                    <td className="py-2 pr-4 font-mono-num whitespace-nowrap">
                      {log.expires.toLocaleString()}
                    </td>
                    <td className="py-2 truncate max-w-md" style={{ color: 'var(--ink-muted)' }}>
                      {log.current ? (
                        <span data-current-session>{acc.secCurrent}</span>
                      ) : (
                        <button
                          type="button"
                          className="cursor-pointer font-semibold disabled:opacity-50"
                          style={{ color: 'var(--accent)' }}
                          disabled={revoke.isPending}
                          onClick={() => revoke.mutate(log.id)}
                        >
                          {acc.secRevoke}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
