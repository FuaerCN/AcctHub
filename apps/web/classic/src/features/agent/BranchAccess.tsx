import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { closeBranch, connectBranch, createBranch, currentBranch, type Workbench } from '../../api/branch';
import { getAuthScope } from '../../api/http';
import { host } from '../../host';
import { useI18n } from '../../i18n';
import { useShopCopy } from '../../i18n/shop';

const words = {
  'zh-CN': [
    '分店管理',
    '创建分店',
    '进入分店',
    '独立密码（12 至 128 位）',
    '动态验证码或恢复码（选填）',
    '分店标识',
    '退出分店',
    '请检查独立密码、店铺标识和验证码。',
    '请从主站管理分店',
    '打款使用平台已核验的收款信息。',
    '人工打款',
    '支付网关',
    '待审核',
    '请设置与主站不同的密码。创建后分店标识不可更改。',
  ],
  'zh-TW': [
    '分店管理',
    '建立分店',
    '進入分店',
    '獨立密碼（12 至 128 位）',
    '動態驗證碼或復原碼（選填）',
    '分店識別碼',
    '登出分店',
    '請檢查獨立密碼、分店識別碼和驗證碼。',
    '請從主站管理分店',
    '付款使用平台已驗證的收款資訊。',
    '人工付款',
    '支付閘道',
    '待審核',
    '請設定與主站不同的密碼。建立後分店識別碼無法變更。',
  ],
  en: [
    'Branch management',
    'Create branch',
    'Open branch',
    'Separate password (12–128 characters)',
    'Authenticator or recovery code (optional)',
    'Branch slug',
    'Sign out of branch',
    'Check the branch password, slug and authentication code.',
    'Manage your branch on the main site',
    'Payouts use the recipient verified by the platform.',
    'Manual',
    'Gateway',
    'Pending review',
    'Use a different password from the main site. The branch slug is permanent.',
  ],
  ja: [
    '支店管理',
    '支店を作成',
    '支店にログイン',
    '専用パスワード（12～128文字）',
    '認証コードまたは復旧コード（任意）',
    '支店ID',
    '支店からログアウト',
    '支店のパスワード、ID と認証コードをご確認ください。',
    '本店から支店を管理してください',
    '振込先は確認済みの口座です。',
    '手動',
    '決済ゲートウェイ',
    '審査待ち',
    '本店と異なるパスワードを設定してください。作成後は支店IDを変更できません。',
  ],
  ko: [
    '분점 관리',
    '분점 만들기',
    '분점 로그인',
    '별도 비밀번호 (12~128자)',
    '인증 코드 또는 복구 코드 (선택)',
    '분점 ID',
    '분점 로그아웃',
    '비밀번호, 분점 ID와 인증 코드를 확인하세요.',
    '본점에서 분점을 관리하세요',
    '확인된 수취인에게 지급됩니다.',
    '수동',
    '결제 게이트웨이',
    '검토 대기',
    '본점과 다른 비밀번호를 사용하세요. 생성한 분점 ID는 변경할 수 없습니다.',
  ],
};
export function useBranchWords() {
  return words[useI18n().locale];
}
export function BranchAccess({ data, changed }: { data: Workbench; changed: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choice, setChoice] = useState<string>();
  const w = useBranchWords();
  const copy = useShopCopy();
  const client = useQueryClient();
  const active = currentBranch();
  const { shops, shopLimit } = data;
  const canCreate = shops.length < shopLimit && (data.agent?.depth ?? 0) < 32;
  // 只有一家店时可直接输入密码。多店时必须明确选择，禁止默认连接列表首项。
  const target = choice ?? active?.slug ?? (shops.length === 1 ? shops[0].slug : shops.length ? '' : '+');
  const creating = target === '+' && canCreate;
  const signingOut = target === active?.slug;
  const hasTarget = creating || shops.some((item) => item.slug === target);
  if (data.origin !== '' && !host.branchSession)
    return (
      <div className="paper-card rounded-2xl p-4 text-xs">
        <a href={data.origin ? `${data.origin}/agent` : undefined}>{w[8]}</a>
      </div>
    );
  return (
    <form
      className="paper-card rounded-2xl p-4 space-y-3"
      aria-busy={busy}
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !hasTarget || host.branchSession) return;
        const scope = getAuthScope();
        const form = e.currentTarget;
        const input = new FormData(form);
        setBusy(true);
        setError('');
        let created = false;
        try {
          if (signingOut) await closeBranch();
          else {
            const password = String(input.get('password'));
            const slug = creating ? await createBranch(String(input.get('slug')).trim(), password) : target;
            if (scope !== getAuthScope() || active !== currentBranch()) return;
            if (creating) {
              created = true;
              setChoice(slug);
            }
            await connectBranch(slug, password, String(input.get('code') ?? '').trim());
          }
          setChoice(undefined);
          form.reset();
        } catch {
          setError(created ? copy.created : signingOut ? copy.expired : w[7]);
        } finally {
          if (scope === getAuthScope()) {
            if (active !== currentBranch()) {
              client.removeQueries({
                queryKey: ['agent'],
                predicate: (q) => !['tiers', 'me', 'withdrawals'].includes(String(q.queryKey[1])),
              });
              changed();
            }
            await client.invalidateQueries({ queryKey: ['agent', 'me'] });
          }
          setBusy(false);
        }
      }}
    >
      <div className="flex flex-wrap gap-2 items-center justify-between">
        <h3 className="font-editorial font-semibold text-base break-all">
          {w[0]} {!active && shops.length === 1 && !creating && `· @${target}`}
        </h3>
        <span
          className="text-xs font-mono-num rounded-full px-3 py-1"
          style={{ background: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
        >
          {copy.quota} · {shops.length} / {shopLimit}
        </span>
      </div>
      {active && (
        <p className="text-xs break-all" style={{ color: 'var(--ink-muted)' }}>
          {copy.current} · <strong style={{ color: 'var(--accent)' }}>@{active.slug}</strong>
        </p>
      )}
      {!host.branchSession && (
        <>
          {!shops.length && !canCreate && <p className="text-xs">{copy.full}</p>}
          {(shops.length > 1 || (shops.length > 0 && canCreate)) && (
            <label className="flex flex-wrap items-center gap-2 text-xs">
              {copy.choose}
              <select
                className="acct-input min-w-0 max-w-full sm:max-w-xs"
                value={target}
                disabled={busy}
                onChange={(event) => {
                  setChoice(event.target.value);
                  setError('');
                }}
              >
                <option value="" disabled>
                  {copy.choose}
                </option>
                {shops.map((item) => (
                  <option key={item.branch} value={item.slug}>
                    {item.brand || item.slug} · @{item.slug}
                  </option>
                ))}
                {canCreate && <option value="+">+ {w[1]}</option>}
              </select>
            </label>
          )}
          {creating && (
            <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
              {w[13]}
            </p>
          )}
          {hasTarget && (
            <fieldset key={target} disabled={busy} className="flex flex-wrap items-end min-w-0 gap-3">
              {creating && (
                <label className="space-y-1.5 text-xs flex-1 min-w-36">
                  {w[5]}
                  <input
                    name="slug"
                    className="acct-input w-full"
                    required
                    maxLength={48}
                    pattern="[a-z0-9][a-z0-9\-]{0,47}"
                    autoCapitalize="off"
                    autoComplete="off"
                    aria-label={w[5]}
                  />
                </label>
              )}
              {!signingOut && (
                <label className="space-y-1.5 text-xs flex-1 min-w-40">
                  {w[3]}
                  <input
                    type="password"
                    name="password"
                    className="acct-input w-full"
                    required
                    minLength={12}
                    maxLength={128}
                    autoComplete={creating ? 'new-password' : 'current-password'}
                    aria-label={w[3]}
                  />
                </label>
              )}
              {!signingOut && !creating && (
                <label className="space-y-1.5 text-xs flex-1 min-w-40">
                  {w[4]}
                  <input
                    name="code"
                    autoComplete="one-time-code"
                    className="acct-input w-full"
                    aria-label={w[4]}
                  />
                </label>
              )}
              <button
                type="submit"
                disabled={busy}
                className="rounded-xl text-xs font-semibold px-4 py-2.5 cursor-pointer disabled:opacity-60"
                style={{ background: 'var(--accent)', color: 'white' }}
              >
                {signingOut ? w[6] : creating ? w[1] : active ? copy.change : w[2]}
              </button>
            </fieldset>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
      )}
    </form>
  );
}
