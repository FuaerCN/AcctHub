import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { ok } from './auth';
import { askDecision, formError } from './decision';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const labels: Record<string, string[]> = {
  'zh-CN': [
    '会员管理与操作记录',
    '冻结账号',
    '恢复账号',
    '撤销所有会话及分销密钥',
    '调增余额',
    '调减余额',
    '最近 50 次操作。余额调整独立记账，不改变销售收入。',
  ],
  'zh-TW': [
    '會員管理與操作記錄',
    '凍結帳號',
    '恢復帳號',
    '撤銷所有工作階段及分銷金鑰',
    '增加餘額',
    '扣減餘額',
    '最近 50 筆操作。餘額調整獨立記帳，不變更銷售收入。',
  ],
  en: [
    'Member controls and history',
    'Suspend account',
    'Restore account',
    'Revoke sessions and reseller keys',
    'Credit wallet',
    'Debit wallet',
    'Last 50 changes. Adjustments are recorded separately from sales.',
  ],
  ja: [
    '会員管理・履歴',
    '利用停止',
    '利用再開',
    '全セッションと販売キーを無効化',
    '残高加算',
    '残高減算',
    '最新50件。残高調整は売上と別に記録します。',
  ],
  ko: [
    '회원 관리 및 기록',
    '계정 정지',
    '계정 복원',
    '세션 및 판매 키 모두 해지',
    '잔액 증가',
    '잔액 차감',
    '최근 50건. 잔액 조정은 매출과 분리하여 기록됩니다.',
  ],
};
const kinds = ['freeze', 'resume', 'revoke', 'credit', 'debit'] as const;
const history = z.object({
  rows: z.array(
    z.object({
      id: z.uuid(),
      action: z.enum(kinds),
      actor: z.string(),
      reason: z.string(),
      at: z.string(),
      cents: z.string().regex(/^\d+$/),
    })
  ),
});
export function Member({
  session,
  t,
  email,
  suspended,
  version,
}: Props & { email: string; suspended: boolean; version: number }) {
  const w = labels[document.documentElement.lang] ?? labels.en;
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<(typeof kinds)[number]>('revoke');
  const money = kind === 'credit' || kind === 'debit';
  const client = useQueryClient();
  const path = '/finance/members';
  const list = useQuery({
    queryKey: ['member', email, version],
    enabled: open,
    queryFn: ({ signal }) => api(history, session, `${path}?email=${encodeURIComponent(email)}`, { signal }),
  });
  const change = useMutation({
    mutationFn: (input: { cents: string; reason: string; requestId: string }) =>
      api(ok, session, path, post({ ...input, email, version, action: kind })),
    onSettled: () => client.invalidateQueries(),
  });
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{w[0]}</summary>
      <form
        key={version}
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          let cents = '0';
          if (money) {
            try {
              cents = amount(f);
            } catch {
              formError(e.currentTarget, t.INVALID);
              return;
            }
          }
          const reason = String(f.get('reason')).trim();
          if (
            await askDecision(
              [email, w[kinds.indexOf(kind) + 1], money ? `¥${formatCny(BigInt(cents))}` : '', reason].join(
                '\n'
              )
            )
          )
            change.mutate({ reason, cents, requestId: crypto.randomUUID() });
        }}
      >
        <select
          value={kind}
          aria-label={w[0]}
          disabled={change.isPending}
          onChange={(e) => setKind(z.enum(kinds).parse(e.target.value))}
        >
          {kinds.map((k, i) =>
            k === (suspended ? 'freeze' : 'resume') ? null : (
              <option key={k} value={k}>
                {w[i + 1]}
              </option>
            )
          )}
        </select>
        {money && <Amount label={t.amount} />}
        <label>
          {t.tradeReason}
          <input name="reason" maxLength={240} required />
        </label>
        <button type="submit" disabled={change.isPending}>
          {t.save}
        </button>
        <Notice result={change} t={t} />
      </form>
      <small>{w[6]}</small>
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {list.data?.rows.map((r) => (
        <p key={r.id}>
          {new Date(r.at).toLocaleString(document.documentElement.lang)} · {r.actor} ·{' '}
          {w[kinds.indexOf(r.action) + 1]} {r.cents !== '0' && `¥${formatCny(BigInt(r.cents))}`} · {r.reason}
        </p>
      ))}
    </details>
  );
}
