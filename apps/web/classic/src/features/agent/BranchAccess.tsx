import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { closeBranch, connectBranch, createBranch, currentBranch, type Workbench } from '../../api/branch';
import { useI18n } from '../../i18n';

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
  const [error, setError] = useState(false);
  const w = useBranchWords();
  const client = useQueryClient();
  const enabled = currentBranch();
  const target = data.branch;
  if (data.origin !== '')
    return (
      <div className="paper-card rounded-2xl p-4 text-xs">
        <a href={data.origin ? `${data.origin}/agent` : undefined}>{w[8]}</a>
      </div>
    );
  return (
    <form
      className="paper-card rounded-2xl p-4 space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        const form = e.currentTarget;
        const input = new FormData(form);
        setBusy(true);
        setError(false);
        try {
          if (enabled) {
            try {
              await closeBranch();
            } finally {
              client.removeQueries({
                queryKey: ['agent'],
                predicate: (q) => !['tiers', 'me'].includes(String(q.queryKey[1])),
              });
            }
          } else {
            const password = String(input.get('password'));
            if (!target) await createBranch(String(input.get('slug')).trim(), password);
            await connectBranch(password, String(input.get('code') ?? '').trim());
          }
          form.reset();
        } catch {
          setError(true);
        } finally {
          changed();
          await client.invalidateQueries({ queryKey: ['agent'] });
          setBusy(false);
        }
      }}
    >
      <h3 className="font-editorial font-semibold text-base">
        {w[0]} {target?.slug}
      </h3>
      {!target && (
        <p className="text-xs" style={{ color: 'var(--ink-muted)' }}>
          {w[13]}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {!target && (
          <input
            name="slug"
            className="acct-input flex-1 min-w-36"
            required
            pattern="[a-z0-9][a-z0-9\\-]{0,47}"
            aria-label={w[5]}
            placeholder={w[5]}
          />
        )}
        {!enabled && (
          <input
            type="password"
            name="password"
            className="acct-input flex-1 min-w-40"
            required
            minLength={12}
            maxLength={128}
            autoComplete={target ? 'current-password' : 'new-password'}
            aria-label={w[3]}
            placeholder={w[3]}
          />
        )}
        {!enabled && target && (
          <input
            name="code"
            autoComplete="one-time-code"
            className="acct-input flex-1 min-w-40"
            aria-label={w[4]}
            placeholder={w[4]}
          />
        )}
        <button
          type="submit"
          disabled={busy}
          className="rounded-xl text-xs font-semibold px-4 py-2 cursor-pointer disabled:opacity-60"
          style={{ background: 'var(--accent)', color: 'white' }}
        >
          {enabled ? w[6] : target ? w[2] : w[1]}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
          {w[7]}
        </p>
      )}
    </form>
  );
}
