import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { Audit } from './Audit';
import { ok, type Person } from './auth';
import { askDecision } from './decision';
import { Amount, amount, Notice, type Props, post } from './fields';
import { Member } from './Member';
import { Rate } from './Rate';
import { Reports } from './Reports';
import { Returns } from './Returns';
import { Reversal } from './Reversal';
import { Statements } from './Statements';
import { api, issue } from './shop';
import { Tiers } from './Tiers';

const cents = z.string().regex(/^-?\d+$/);
const account = z.object({
  guest: z.boolean(),
  suspended: z.boolean(),
  rate: z.number(),
  version: z.number(),
  email: z.string(),
  parent: z.string().nullable(),
  bps: z.number(),
  role: z.enum(['agent', 'admin', 'member']),
});
const withdrawal = z.object({
  id: z.uuid(),
  email: z.string(),
  cents,
  state: z.enum(['pending', 'approved', 'rejected', 'paid']),
  reference: z.string().nullable(),
  gateway: z.enum(['approved', 'unknown', 'failed', 'paid', 'cancelled']).nullable().optional(),
});
const schema = z.object({
  wallet: cents,
  withdrawable: cents,
  debt: cents,
  withdrawals: z.array(withdrawal),
  accounts: z.array(account).optional(),
  report: z
    .object({
      sales: cents,
      tierIncome: cents,
      feeIncome: cents,
      cost: cents,
      commission: cents,
      profit: cents,
      issues: z.number(),
    })
    .optional(),
});
const price = (n: string) => `¥${formatCny(BigInt(n))}`;
type User = z.infer<typeof account>;
function Promote({ session, t, email }: Props & { email: string }) {
  const client = useQueryClient();
  const grant = useMutation({
    mutationFn: () => api(ok, session, '/agents', post({ email })),
    onSuccess: () => client.invalidateQueries({ queryKey: ['finance'] }),
  });
  return (
    <>
      <button
        className="plain"
        type="button"
        disabled={grant.isPending}
        onClick={async () => {
          if (await askDecision(`${t.promote} · ${email}?`)) grant.mutate();
        }}
      >
        {t.promote}
      </button>
      <Notice result={grant} t={t} />
    </>
  );
}
function Relation({ session, t, user, agents }: Props & { user: User; agents: User[] }) {
  const client = useQueryClient();
  const update = useMutation({
    mutationFn: (data: FormData) =>
      api(
        ok,
        session,
        '/finance/relations',
        post({ email: user.email, parent: data.get('parent') || null, bps: Number(data.get('bps')) })
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['finance'] }),
  });
  return (
    <details>
      <summary>
        {user.email} · {t[user.role]} · {user.bps / 100}%
      </summary>
      {user.role !== 'admin' && (
        <Member
          key={user.version}
          t={t}
          session={session}
          email={user.email}
          suspended={user.suspended}
          version={user.version}
        />
      )}
      {user.role === 'agent' && !user.suspended && (
        <Rate t={t} session={session} version={user.version} email={user.email} rate={user.rate} />
      )}
      {user.role === 'member' && !user.suspended && !user.guest && (
        <Promote t={t} session={session} email={user.email} />
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          update.mutate(new FormData(e.currentTarget));
        }}
      >
        <label>
          {t.parent}
          <select name="parent" defaultValue={user.parent ?? ''}>
            <option value="">{t.none}</option>
            {agents
              .filter((a) => a.email !== user.email)
              .map((a) => (
                <option key={a.email}>{a.email}</option>
              ))}
          </select>
        </label>
        <label>
          {t.bps}
          <input type="number" name="bps" min={0} max={10000} defaultValue={user.bps} required />
        </label>
        <Notice result={update} t={t} />
        <button disabled={update.isPending} type="submit">
          {t.save}
        </button>
      </form>
    </details>
  );
}
const gatewayCopy: Record<string, string[]> = {
  'zh-CN': [
    '网关打款',
    '将向预先核实的收款人实际转账。确认金额和收款人后继续。',
    '等待网关核实，禁止重复转账',
    '网关确认失败，余额已退回',
  ],
  'zh-TW': [
    '閘道付款',
    '將向預先核實的收款人實際轉帳。確認金額和收款人後繼續。',
    '等待閘道核實，禁止重複轉帳',
    '閘道確認失敗，餘額已退回',
  ],
  en: [
    'Send payout',
    'This transfers money to the verified recipient. Check the amount and recipient.',
    'Awaiting confirmation. Do not transfer again.',
    'Payout failed. Funds returned.',
  ],
  ja: [
    '送金する',
    '確認済みの受取人に送金します。金額と受取人を確認してください。',
    '照会中。再送金しないでください。',
    '送金失敗。残高に返金済み。',
  ],
  ko: [
    '송금',
    '검증된 수취인에게 송금합니다. 금액과 수취인을 확인하세요.',
    '조회 중입니다. 중복 송금하지 마세요.',
    '송금 실패. 잔액이 반환되었습니다.',
  ],
};
function Review({ session, t, row, lang }: Props & { lang: string; row: z.infer<typeof withdrawal> }) {
  const client = useQueryClient();
  const [send, warn, unknown, failed] = gatewayCopy[lang] ?? gatewayCopy.en;
  const update = useMutation({
    mutationFn: ({ action, reference }: { action: string; reference?: string }) =>
      api(
        ok,
        session,
        `/withdrawals/${row.id}/${action}`,
        post(action === 'send' ? { confirm: true, cents: row.cents } : { reference })
      ),
    onSettled: () => client.invalidateQueries(),
  });
  return (
    <>
      <Notice result={update} t={t} />
      {row.state === 'pending' && (
        <div className="buttons">
          {(['reject', 'approve'] as const).map((action) => (
            <button
              key={action}
              type="button"
              disabled={update.isPending}
              className={action === 'reject' ? 'plain' : ''}
              onClick={() => update.mutate({ action })}
            >
              {t[action]}
            </button>
          ))}
        </div>
      )}
      {row.gateway === 'unknown' && <p role="status">{unknown}</p>}
      {row.gateway === 'failed' && <p>{failed}</p>}
      {row.gateway === 'approved' && (
        <div className="buttons">
          <button
            type="button"
            disabled={update.isPending}
            onClick={async () => {
              if (await askDecision(`${row.email} · ${price(row.cents)}\n${warn}`))
                update.mutate({ action: 'send' });
            }}
          >
            {send}
          </button>
          <button
            type="button"
            className="plain"
            disabled={update.isPending}
            onClick={async () => {
              if (await askDecision(t.rejectUnpaid)) update.mutate({ action: 'reject' });
            }}
          >
            {t.reject}
          </button>
        </div>
      )}
      {row.state === 'approved' && !row.gateway && (
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            update.mutate({
              action: 'pay',
              reference: String(new FormData(e.currentTarget).get('reference')),
            });
          }}
        >
          <input
            name="reference"
            required
            aria-label={t.reference}
            placeholder={t.reference}
            maxLength={120}
          />
          <button type="submit" disabled={update.isPending}>
            {t.pay}
          </button>
          <button
            className="plain"
            type="button"
            disabled={update.isPending}
            onClick={async () => {
              if (await askDecision(`${row.email} · ${price(row.cents)}\n${t.rejectUnpaid}`))
                update.mutate({ action: 'reject' });
            }}
          >
            {t.reject}
          </button>
        </form>
      )}
    </>
  );
}
function Withdraw({ session, t }: Props) {
  const client = useQueryClient();
  const original = useRef<{ requestId: string; cents: string } | null>(null);
  const send = useMutation({
    mutationFn: (form: FormData) => {
      original.current ??= { requestId: crypto.randomUUID(), cents: amount(form) };
      return api(ok, session, '/withdrawals', post(original.current));
    },
    onSettled: (_, err) => {
      if (!err || issue(err) !== 'INTERNAL') original.current = null;
      return client.invalidateQueries();
    },
  });
  const unsure = send.error && issue(send.error) === 'INTERNAL';
  return (
    <form
      id="withdraw-form"
      onSubmit={(e) => {
        e.preventDefault();
        const form = e.currentTarget;
        send.mutate(new FormData(form), { onSuccess: () => form.reset() });
      }}
    >
      <fieldset disabled={Boolean(unsure) || send.isPending}>
        <Amount label={t.amount} />
      </fieldset>
      <Notice result={send} t={t} />
      <button type="submit" disabled={send.isPending}>
        {unsure ? t.retry : t.withdraw}
      </button>
    </form>
  );
}
export function Finance({
  session,
  t,
  user,
  lang,
  agentOverview,
}: Props & { user: Person; lang: string; agentOverview?: boolean }) {
  const client = useQueryClient();
  const { data, error, refetch } = useQuery({
    queryKey: ['finance'],
    queryFn: ({ signal }) => api(schema, session, '/finance', { signal }),
  });
  const Container = agentOverview ? 'section' : 'main';
  if (error || !data)
    return (
      <Container>
        {error ? (
          <>
            <p role="alert">{t[issue(error)]}</p>
            <button type="button" onClick={() => refetch()}>
              {t.retry}
            </button>
          </>
        ) : (
          t.busy
        )}
      </Container>
    );
  const { report, accounts, withdrawals } = data;
  if (agentOverview && user.role === 'agent')
    return (
      <section className="agent-overview">
        <div className="grid">
          {[
            [t.wallet, price(data.wallet)],
            [t.withdrawable, price(data.withdrawable)],
            [t.debt, price(data.debt)],
            [t.withdrawals, String(withdrawals.length)],
          ].map(([label, value]) => (
            <article key={label}>
              <small>{label}</small>
              <h2>{value}</h2>
            </article>
          ))}
        </div>
        <div className="grid start">
          <article>
            <h2>{t.withdraw}</h2>
            <Withdraw session={session} t={t} />
          </article>
          <article>
            <div className="between">
              <h2>{t.withdrawals}</h2>
              <button type="button" className="plain" onClick={() => void refetch()}>
                {t.refresh}
              </button>
            </div>
            {!withdrawals.length && <small>{t.empty}</small>}
            {withdrawals.map((row) => (
              <div className="between" key={row.id}>
                <b>{price(row.cents)}</b>
                <span>{t[row.state]}</span>
              </div>
            ))}
          </article>
        </div>
      </section>
    );
  const agents = accounts?.filter((a) => a.role === 'agent') ?? [];
  return (
    <Container>
      <Tiers session={session} lang={lang} t={t} />
      <div className="between">
        <h1>{t.finance}</h1>
        <button
          className="plain"
          type="button"
          onClick={() => {
            refetch();
            client.invalidateQueries({ queryKey: ['wallet'] });
          }}
        >
          {t.refresh}
        </button>
      </div>
      <div className="grid start">
        <article>
          <small>{t.wallet}</small>
          <strong>{price(data.wallet)}</strong>
          {user.role === 'agent' && (
            <>
              <p>
                {t.withdrawable} · {price(data.withdrawable)}
              </p>
              <p>
                {t.debt} · {price(data.debt)}
              </p>
              <Withdraw session={session} t={t} />
            </>
          )}
        </article>
        {report && (
          <article>
            {(['sales', 'tierIncome', 'feeIncome', 'cost', 'commission', 'profit'] as const).map((k) => (
              <div className="between" key={k}>
                {k === 'cost' ? t.expenses : t[k]}
                <b>{price(report[k])}</b>
              </div>
            ))}
            <p role={report.issues ? 'alert' : 'status'}>
              {t.issues} · {report.issues}
            </p>
          </article>
        )}
      </div>
      {user.role === 'admin' && (
        <>
          <Audit session={session} t={t} lang={lang} />
          <Statements session={session} t={t} lang={lang} />
          <Reports t={t} session={session} lang={lang} />
          <Returns t={t} session={session} lang={lang} />
          <Reversal t={t} session={session} lang={lang} />
        </>
      )}
      {accounts && (
        <>
          <h2>{t.relations}</h2>
          <article>
            {accounts.map((row) => (
              <Relation session={session} t={t} key={row.email} user={row} agents={agents} />
            ))}
          </article>
        </>
      )}
      {user.role !== 'member' && (
        <>
          <h2>{t.withdrawals}</h2>
          {!withdrawals.length && <small>{t.empty}</small>}
          {withdrawals.map((row) => (
            <article key={row.id} className="order">
              <div className="between">
                <b>{row.email}</b>
                <b>
                  {price(row.cents)} · {t[row.state]}
                </b>
              </div>
              <code>{row.reference ?? row.id}</code>
              {user.role === 'admin' && <Review lang={lang} session={session} t={t} row={row} />}
            </article>
          ))}
        </>
      )}
      <Wallet t={t} session={session} />
    </Container>
  );
}

const pageSchema = z.object({
  lines: z.array(z.object({ event: z.string(), at: z.string(), delta: cents })),
  next: z.string().nullable(),
});
function Wallet({ t, session }: Props) {
  const [history, setHistory] = useState<string[]>([]);
  const before = history.at(-1);
  const page = useQuery({
    queryKey: ['wallet', before],
    queryFn: ({ signal }) =>
      api(
        pageSchema,
        session,
        before ? `/finance/wallet?before=${encodeURIComponent(before)}` : '/finance/wallet',
        {
          signal,
        }
      ),
  });
  if (page.error)
    return (
      <p role="alert">
        {t[issue(page.error)]}
        <button type="button" onClick={() => page.refetch()}>
          {t.retry}
        </button>
      </p>
    );
  if (!page.data) return <p>{t.busy}</p>;
  const { lines, next } = page.data;
  return (
    <>
      {' '}
      <h2>{t.balanceLog}</h2>
      {!lines.length && <small>{t.empty}</small>}
      {lines.map((line) => (
        <article key={line.event} className="between order">
          <div>
            <small>{new Date(line.at).toLocaleString(document.documentElement.lang)}</small>
            <code>{line.event}</code>
          </div>
          <b>{price(line.delta)}</b>
        </article>
      ))}
      <div className="buttons">
        <button type="button" disabled={!before} onClick={() => setHistory(history.slice(0, -1))}>
          {t.previous}
        </button>
        <button type="button" disabled={!next} onClick={() => next && setHistory([...history, next])}>
          {t.next}
        </button>
      </div>
    </>
  );
}
