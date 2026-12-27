import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const words: Record<
  string,
  { title: string; ready: string; leased: string; dead: string; sent: string; attempts: string }
> = {
  'zh-CN': {
    title: '履约回调记录',
    ready: '等待重试',
    leased: '投递中',
    dead: '投递失败',
    sent: '已送达',
    attempts: '投递次数',
  },
  'zh-TW': {
    title: '履約回呼紀錄',
    ready: '等待重試',
    leased: '傳送中',
    dead: '傳送失敗',
    sent: '已送達',
    attempts: '傳送次數',
  },
  en: {
    title: 'Order webhooks',
    ready: 'Retry pending',
    leased: 'Sending',
    dead: 'Failed',
    sent: 'Delivered',
    attempts: 'Attempts',
  },
  ja: {
    title: '注文ウェブフック',
    ready: '再試行待ち',
    leased: '送信中',
    dead: '失敗',
    sent: '送信済み',
    attempts: '試行回数',
  },
  ko: {
    title: '주문 웹훅',
    ready: '재시도 대기',
    leased: '전송 중',
    dead: '실패',
    sent: '전송 완료',
    attempts: '시도 횟수',
  },
};
const entry = z.object({
  id: z.uuid(),
  orderId: z.uuid(),
  state: z.enum(['reserved', 'claimed', 'refunded', 'revoked']),
  status: z.enum(['ready', 'leased', 'sent', 'dead']),
  generation: z.number(),
  httpStatus: z.number().nullable(),
  occurredAt: z.string(),
});
const listing = z.object({ items: z.array(entry), more: z.boolean() });
export function Hooks({ session, t, lang }: Props & { lang: string }) {
  const w = words[lang] ?? words.en;
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState(false);
  const q = useQuery({
    queryKey: ['hooks', page],
    enabled: open,
    queryFn: ({ signal }) => api(listing, session, `/manage/hooks?page=${page}`, { signal }),
  });
  const retry = useMutation({
    mutationFn: ({ id, generation }: z.infer<typeof entry>) =>
      api(z.object({ ok: z.literal(true) }), session, '/manage/hooks/retry', post({ id, generation })),
    onSuccess: () => q.refetch(),
  });
  return (
    <section style={{ gridColumn: '1/-1' }}>
      <details onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary>{w.title}</summary>
        <button type="button" className="plain" disabled={q.isFetching} onClick={() => q.refetch()}>
          {t.refresh}
        </button>
        {q.error && <p role="alert">{t[issue(q.error)]}</p>}
        <Notice t={t} result={retry} />
        {q.data && !q.data.items.length && <p>{t.empty}</p>}
        {q.data?.items.map((row) => (
          <article key={row.id} style={{ overflowWrap: 'anywhere' }}>
            <strong>
              {t[row.state]} · {w[row.status]} {row.httpStatus && `HTTP ${row.httpStatus}`}
            </strong>
            <p>{row.orderId}</p>
            <small>
              {new Date(row.occurredAt).toLocaleString(lang)} · {w.attempts} {row.generation}
            </small>
            {row.status === 'dead' && (
              <button type="button" disabled={retry.isPending} onClick={() => retry.mutate(row)}>
                {t.retry}
              </button>
            )}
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
      </details>
    </section>
  );
}
