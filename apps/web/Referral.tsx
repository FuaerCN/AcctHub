import { useMutation, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import type { Person } from './auth';
import { Notice, type Props, post } from './fields';
import { referralText } from './referralText';
import { api, issue } from './shop';

const creditText = {
  'zh-CN': [
    '推广消费金',
    '待抵扣',
    '普通会员邀请奖励（基点）',
    '普通会员邀请的顾客领取普通订单后，按毛利奖励消费金。代理分佣单和已抵消费金的订单不返。仅可抵普通购物，退款原路退回，不能转账或提现。已使用的奖励被撤销时由后续消费金抵扣。设为 0 关闭新奖励。',
    '最近 20 笔',
  ],
  'zh-TW': [
    '推廣消費金',
    '待抵扣',
    '一般會員邀請獎勵（基點）',
    '一般會員邀請的顧客領取一般訂單後，按毛利獎勵消費金。代理分佣單及已折抵消費金的訂單不返。僅供一般購物，退款按原方式退回，不可轉帳或提領。已用獎勵撤銷時由後續消費金抵扣。設為 0 關閉新獎勵。',
    '最近 20 筆',
  ],
  en: [
    'Referral credit',
    'To offset',
    'Member referral rate (bp)',
    'Members earn credit on the margin of referred retail orders at claim. No reward on commission or credit-funded orders. Retail use only. Refunds restore the original payment mix. No transfers or withdrawals. Reversed rewards already spent are offset against future credits. Set 0 to stop new rewards.',
    'Last 20 entries',
  ],
  ja: [
    '紹介ポイント',
    '相殺待ち',
    '一般会員の紹介率（bp）',
    '一般会員が紹介した通常注文の受取時に粗利から付与。代理店報酬・ポイント利用注文は対象外。通常購入専用で送金や出金はできません。返金は元の支払い方法に戻り、取消済みの使用分は今後の付与から相殺されます。0で新規付与停止。',
    '直近20件',
  ],
  ko: [
    '추천 적립금',
    '상계 예정',
    '일반 회원 추천 비율(bp)',
    '일반 회원이 추천한 일반 주문의 수령 시 마진 기준으로 지급합니다. 수수료 또는 적립금 사용 주문은 제외합니다. 일반 구매 전용이며 이체 및 출금이 불가합니다. 환불은 원 결제 방식대로 처리하고 사용한 보상 취소분은 향후 적립금에서 차감합니다. 0은 신규 지급 중지입니다.',
    '최근 20건',
  ],
};
export function Referral({ t, session, lang, user }: Props & { lang: string; user: Person }) {
  const [title, due, rate, help, history] = creditText[lang as keyof typeof creditText] ?? creditText.en;
  const w = referralText(lang);
  const query = useQuery({
    queryKey: ['referrals', user.slug, user.email],
    queryFn: ({ signal }) =>
      api(
        z.object({
          invite: z.uuid(),
          credit: z.string(),
          pending: z.string(),
          creditBps: z.int(),
          version: z.int(),
          lines: z.array(z.object({ event: z.string(), delta: z.string(), at: z.string() })),
          bps: z.number(),
          count: z.number(),
        }),
        session,
        '/referrals',
        {
          signal,
        }
      ),
  });
  const save = useMutation({
    mutationFn: (bps: number) => api(z.object({ ok: z.literal(true) }), session, '/referrals', post({ bps })),
    onSuccess: async () => {
      await query.refetch();
    },
  });
  const configureCredits = useMutation({
    mutationFn: (body: { version: number; bps: number }) =>
      api(z.object({ ok: z.literal(true) }), session, '/referrals/credits', post(body)),
    onSettled: async () => {
      await query.refetch();
    },
  });
  const copy = useMutation({ mutationFn: async (url: string) => navigator.clipboard.writeText(url) });
  if (query.error) return <p role="alert">{t[issue(query.error)]}</p>;
  if (!query.data) return <p>{t.busy}</p>;
  const { invite, count, bps, credit, creditBps, pending, version, lines } = query.data;
  const url = new URL('/', location.origin);
  url.searchParams.set('shop', user.slug);
  url.searchParams.set('invite', invite);
  return (
    <section>
      <h2>{w.title}</h2>
      <p>
        {w.count} · {count}
      </p>
      <div className="inline">
        <input readOnly value={url.href} aria-label={w.title} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" onClick={() => copy.mutate(url.href)}>
          {copy.isSuccess ? t.copied : t.copyCode}
        </button>
      </div>
      {copy.error && <p role="alert">{t.retry}</p>}
      {user.role === 'admin' ? (
        <>
          <p>{w.hint}</p>
          <form
            key={bps}
            className="inline"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(Number(new FormData(e.currentTarget).get('bps')));
            }}
          >
            <label>
              {t.bps}
              <input name="bps" type="number" min={0} max={10000} required defaultValue={bps} />
            </label>
            <button type="submit" disabled={save.isPending}>
              {t.save}
            </button>
          </form>
          <Notice result={save} t={t} />
        </>
      ) : user.role === 'agent' ? (
        <p>{bps > 0 ? `${t.bps} · ${bps / 100}%` : w.none}</p>
      ) : null}
      <h3>
        {title} · ¥{formatCny(BigInt(credit))}
      </h3>
      {pending !== '0' && (
        <p>
          {due} · ¥{formatCny(BigInt(pending))}
        </p>
      )}
      <p>{help}</p>
      {user.role === 'admin' ? (
        <>
          <form
            key={version}
            className="inline"
            onSubmit={(e) => {
              e.preventDefault();
              configureCredits.mutate({ version, bps: Number(new FormData(e.currentTarget).get('credit')) });
            }}
          >
            <label>
              {rate}
              <input name="credit" type="number" required min={0} max={10000} defaultValue={creditBps} />
            </label>
            <button type="submit" disabled={configureCredits.isPending}>
              {t.save}
            </button>
          </form>
          <Notice t={t} result={configureCredits} />
        </>
      ) : (
        <p>
          {rate} · {creditBps}
        </p>
      )}
      {!!lines.length && (
        <details>
          <summary>{history}</summary>
          {lines.map((line) => (
            <p key={line.event}>
              {new Date(line.at).toLocaleString(lang)} · {formatCny(BigInt(line.delta))} CNY ·{' '}
              <code>{line.event}</code>
            </p>
          ))}
        </details>
      )}
    </section>
  );
}
