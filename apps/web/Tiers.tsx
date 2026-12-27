import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const labels = {
  'zh-CN': [
    '代理开通与升级',
    '本级一次性费用（元）',
    '直属上级奖励（基点）',
    '分销毛利让利（基点）',
    '开放购买',
    '每级仅收一次。100 基点为 1%。让利按毛利计算，与人工让利取高值。奖励仅给有效直属代理。',
    '当前等级',
    '我确认从钱包支付本级费用',
    '支付并开通',
    '当前无可购买的下一级',
    '已购记录',
    'L1 开通代理权限，可申请分店。后续等级提高分销让利。',
  ],
  'zh-TW': [
    '代理開通與升級',
    '本級一次性費用（元）',
    '直屬上級獎勵（基點）',
    '分銷毛利讓利（基點）',
    '開放購買',
    '每級只收一次。100 基點為 1%。讓利按毛利計算，與人工讓利取高值。獎勵只給有效直屬代理。',
    '目前等級',
    '我確認從錢包支付本級費用',
    '付款開通',
    '目前無可購買的下一級',
    '已購記錄',
    'L1 開通代理權限，可申請分店。後續等級提高分銷讓利。',
  ],
  en: [
    'Agent access and upgrades',
    'One-time fee (CNY)',
    'Direct sponsor reward (bp)',
    'Reseller margin discount (bp)',
    'Open for purchase',
    'One charge per level. 100 bp = 1%. The higher of the tier and manual margin discounts applies. Only the active direct agent receives a reward.',
    'Current level',
    'I confirm payment of this fee from my wallet',
    'Pay and activate',
    'No next level available',
    'Purchase history',
    'L1 grants agent access and branch eligibility. Higher levels increase the reseller margin discount.',
  ],
  ja: [
    '代理店登録と昇格',
    '今回の料金（元）',
    '直属代理店報酬（bp）',
    '粗利割引（bp）',
    '購入可能',
    '各レベルで一度だけ課金。100 bp は 1%。粗利に対する割引は個別設定と高い方を適用。報酬は有効な直属代理店のみ。',
    '現在のレベル',
    'ウォレットからの支払いに同意します',
    '支払いと有効化',
    '次のレベルは購入できません',
    '購入履歴',
    'L1 で代理店登録と支店開設が可能。上位では粗利割引が増えます。',
  ],
  ko: [
    '대리점 등록 및 승급',
    '일회성 요금(CNY)',
    '직속 상위 대리점 보상(bp)',
    '재판매 마진 할인(bp)',
    '구매 허용',
    '등급별 1회 결제. 100 bp는 1%입니다. 마진 할인은 개별 할인과 비교해 높은 쪽을 적용합니다. 활성 직속 대리점에만 보상합니다.',
    '현재 등급',
    '지갑에서 등급 요금 결제에 동의합니다',
    '결제 및 활성화',
    '구매 가능한 다음 등급 없음',
    '구매 기록',
    'L1은 대리점 자격과 지점 개설 권한을 제공합니다. 상위 등급은 마진 할인이 높아집니다.',
  ],
};
const plan = z.object({
  level: z.int(),
  version: z.int(),
  enabled: z.boolean(),
  cents: z.string(),
  bps: z.int(),
  discountBps: z.int(),
});
const schema = z.object({
  admin: z.boolean(),
  guest: z.boolean(),
  level: z.int(),
  discount: z.int(),
  levels: z.array(plan),
  history: z.array(z.object({ level: z.int(), cents: z.string(), at: z.string(), id: z.uuid() })),
});
export function Tiers({ t, session, lang }: Props & { lang: string }) {
  const [title, fee, reward, discount, enabled, note, current, confirm, pay, empty, history, benefits] =
    labels[lang as keyof typeof labels] ?? labels.en;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['tiers'],
    queryFn: ({ signal }) => api(schema, session, '/tiers', { signal }),
  });
  const change = useMutation({
    mutationFn: ({ path, body }: { path: string; body: object }) =>
      api(z.object({ ok: z.literal(true) }), session, `/tiers/${path}`, post(body)),
    onSettled: () => client.invalidateQueries(),
  });
  const data = query.data;
  if (query.error) return <p role="alert">{t[issue(query.error)]}</p>;
  if (!data || data.guest || (!data.admin && !data.level && !data.levels.some((r) => r.level === 1)))
    return null;
  const next = data.levels.find(
    (r) => r.level === data.level + 1 && r.enabled && (r.level === 1 || r.discountBps > data.discount)
  );
  const busy = change.isPending || query.isFetching;
  return (
    <details>
      <summary>{title}</summary>
      <p>
        {benefits} {note}
      </p>
      {data.admin ? (
        [1, 2, 3].map((level) => {
          const row = data.levels.find((item) => item.level === level);
          return (
            <form
              key={`${level}-${row?.version}`}
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                change.mutate({
                  path: 'config',
                  body: {
                    level,
                    version: row?.version ?? 0,
                    cents: amount(f),
                    bps: Number(f.get('bps')),
                    discountBps: Number(f.get('discountBps')),
                    enabled: f.has('enabled'),
                  },
                });
              }}
            >
              <fieldset disabled={busy}>
                <legend>L{level}</legend>
                <Amount label={fee} value={row ? formatCny(BigInt(row.cents)) : ''} />
                <label>
                  {reward}
                  <input type="number" name="bps" required min={0} max={10000} defaultValue={row?.bps ?? 0} />
                </label>
                <label>
                  {discount}
                  <input
                    type="number"
                    name="discountBps"
                    required
                    min={level === 1 ? 0 : 1}
                    max={10000}
                    defaultValue={row?.discountBps ?? (level === 1 ? 0 : '')}
                  />
                </label>
                <label>
                  <input type="checkbox" name="enabled" defaultChecked={row?.enabled ?? false} />
                  {enabled}
                </label>
                <button type="submit">{t.save}</button>
              </fieldset>
            </form>
          );
        })
      ) : (
        <>
          <p>
            {current} L{data.level} · {discount} {data.discount}
          </p>
          {next ? (
            <form
              key={`${next.level}-${next.version}`}
              onSubmit={(e) => {
                e.preventDefault();
                change.mutate({
                  path: 'upgrade',
                  body: {
                    level: next.level,
                    version: next.version,
                    requestId: crypto.randomUUID(),
                    expectedCents: next.cents,
                    confirmed: true,
                  },
                });
              }}
            >
              <strong>
                L{next.level} · ¥{formatCny(BigInt(next.cents))}
              </strong>
              <p>
                {discount} {next.discountBps} · {reward} {next.bps}
              </p>
              <label>
                <input type="checkbox" required />
                {confirm}
              </label>
              <button type="submit" disabled={busy}>
                {pay}
              </button>
            </form>
          ) : (
            <p>{empty}</p>
          )}
          {!!data.history.length && (
            <details>
              <summary>{history}</summary>
              {data.history.map((row) => (
                <p key={row.id}>
                  L{row.level} · ¥{formatCny(BigInt(row.cents))} · {new Date(row.at).toLocaleString(lang)} ·{' '}
                  <code>{row.id}</code>
                </p>
              ))}
            </details>
          )}
        </>
      )}
      <Notice result={change} t={t} />
    </details>
  );
}
