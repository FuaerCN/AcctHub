import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { Notice, type Props, post } from './fields';
import { journey } from './JourneyText';
import { api, issue } from './shop';

type Local = Props & { lang: string };
type Words = {
  title: string;
  days: string;
  hint: string;
  pending: string;
  active: string;
  expired: string;
  language: string;
};
const words: Record<string, Words> = {
  'zh-CN': {
    title: '合租席位',
    days: '领取后服务天数',
    hint: '0 表示不限时。到期后不自动回收凭据，请在外部服务中移除席位。',
    pending: '有待领取订单，暂不可修改期限。',
    active: '服务中',
    expired: '已到期',
    language: '到期提醒邮件语言',
  },
  'zh-TW': {
    title: '合租席位',
    days: '領取後服務天數',
    hint: '0 表示不限時。到期後不自動回收憑證，請在外部服務中移除席位。',
    pending: '有待領取訂單，暫不可修改期限。',
    active: '服務中',
    expired: '已到期',
    language: '到期提醒郵件語言',
  },
  en: {
    title: 'Shared seats',
    days: 'Service days from claim',
    hint: '0 means unlimited. Remove expired seats in the external service. Credentials are never recycled.',
    pending: 'The term is locked while orders await claim.',
    active: 'Active',
    expired: 'Expired',
    language: 'Expiry email language',
  },
  ja: {
    title: '共有席',
    days: '受取後の利用日数',
    hint: '0 は無期限です。認証情報は再利用されません。期限後は外部サービス側で席を削除してください。',
    pending: '未受取の注文があるため期間は変更できません。',
    active: '利用中',
    expired: '期限切れ',
    language: '期限通知の言語',
  },
  ko: {
    title: '공유 좌석',
    days: '수령 후 이용 일수',
    hint: '0은 무제한입니다. 만료된 좌석은 외부 서비스에서 삭제하세요. 인증 정보는 재사용하지 않습니다.',
    pending: '수령 대기 주문이 있어 기간을 변경할 수 없습니다.',
    active: '이용 중',
    expired: '만료',
    language: '만료 알림 이메일 언어',
  },
};
const labels = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語', ko: '한국어' };
const setting = z.object({
  sku: z.uuid(),
  title: z.string(),
  days: z.number(),
  version: z.number(),
  pending: z.boolean(),
});
const result = z.object({ ok: z.literal(true) });
const listing = z.object({
  mail: z.boolean(),
  hours: z.number(),
  lang: z.string(),
  more: z.boolean(),
  items: z.array(
    z.object({
      id: z.uuid(),
      title: z.string(),
      days: z.number(),
      expiresAt: z.string(),
      state: z.enum(['active', 'expired', 'revoked']),
    })
  ),
});
export function Term({ days }: { days?: number }) {
  const w = words[document.documentElement.lang] ?? words.en;
  return days ? (
    <small>
      {w.days} · {days}
    </small>
  ) : null;
}
export function SeatSettings({ t, session, lang }: Local) {
  const w = words[lang] ?? words.en;
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ['seat-settings'],
    queryFn: ({ signal }) => api(z.array(setting), session, '/manage/seats', { signal }),
  });
  const save = useMutation({
    mutationFn: (input: { sku: string; version: number; days: number }) =>
      api(result, session, '/manage/seats', post(input)),
    onSuccess: () =>
      Promise.all(
        ['seat-settings', 'store', 'public', 'catalog', 'site'].map((key) =>
          client.invalidateQueries({ queryKey: [key] })
        )
      ),
  });
  return (
    <section style={{ gridColumn: '1/-1' }}>
      <details>
        <summary>{w.title}</summary>
        <p>{w.hint}</p>
        <button type="button" className="plain" onClick={() => q.refetch()} disabled={q.isFetching}>
          {t.refresh}
        </button>
        {q.error && <p role="alert">{t[issue(q.error)]}</p>}
        {q.data && !q.data.length && <p>{t.empty}</p>}
        {q.data?.map((row) => (
          <form
            key={`${row.sku}:${row.version}`}
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate({
                sku: row.sku,
                version: row.version,
                days: Number(new FormData(e.currentTarget).get('days')),
              });
            }}
          >
            <label>
              {row.title} · {w.days}
              <input
                name="days"
                type="number"
                min={0}
                max={3650}
                required
                disabled={row.pending}
                defaultValue={row.days}
              />
            </label>
            {row.pending ? (
              <small>{w.pending}</small>
            ) : (
              <button type="submit" disabled={save.isPending}>
                {t.save}
              </button>
            )}
          </form>
        ))}
        <Notice t={t} result={save} />
      </details>
    </section>
  );
}
export function Seats({ t, session, lang }: Local) {
  const w = words[lang] ?? words.en;
  const [page, setPage] = useState(0);
  const q = useQuery({
    queryKey: ['seats', page],
    queryFn: ({ signal }) => api(listing, session, `/seats?page=${page}`, { signal }),
    refetchInterval: import.meta.env.MODE === 'demo' ? false : 60000,
  });
  const save = useMutation({
    mutationFn: (input: { lang: string; hours?: number }) =>
      api(result, session, '/seats/language', post(input)),
    onSuccess: () => q.refetch(),
  });
  if (q.error) return <p role="alert">{t[issue(q.error)]}</p>;
  if (!q.data?.items.length && !page) return null;
  return (
    <section style={{ gridColumn: '1/-1' }}>
      <h2>{journey(lang)('subscriptions')}</h2>
      {q.data?.mail && (
        <>
          <small>{journey(lang)('rule')}</small>
          <label>
            {journey(lang)('reminder')}
            <select
              id="notice-hours"
              disabled={save.isPending}
              value={q.data.hours}
              onChange={(e) =>
                save.mutate({ hours: Number(e.currentTarget.value), lang: q.data?.lang ?? lang })
              }
            >
              {[0, 24, 72, 168].map((h) => (
                <option key={h} value={h}>
                  {h ? `${h} ${journey(lang)('hours')}` : journey(lang)('off')}
                </option>
              ))}
            </select>
          </label>
          <label>
            {w.language}
            <select
              disabled={save.isPending}
              value={q.data.lang}
              onChange={(e) => save.mutate({ lang: e.currentTarget.value })}
            >
              {Object.entries(labels).map(([code, label]) => (
                <option key={code} value={code}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Notice t={t} result={save} />
        </>
      )}
      {q.data?.items.map((item) => (
        <article key={item.id}>
          <b>
            {item.title} · {item.state === 'revoked' ? t.revoked : w[item.state]}
          </b>
          <p style={{ overflowWrap: 'anywhere' }}>{item.id}</p>
          <Term days={item.days} /> ·{' '}
          <time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleString(lang)}</time>
        </article>
      ))}
      {page > 0 && (
        <button type="button" onClick={() => setPage(page - 1)}>
          {t.previous}
        </button>
      )}
      {q.data?.more && (
        <button type="button" onClick={() => setPage(page + 1)}>
          {t.next}
        </button>
      )}
    </section>
  );
}
