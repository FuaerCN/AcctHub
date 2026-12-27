import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const copy: Record<
  string,
  {
    notice: string;
    help: string;
    manage: string;
    title: string;
    body: string;
    live: string;
    draft: string;
    alert: string;
    cancel: string;
    add: string;
  }
> = {
  'zh-CN': {
    notice: '商城公告',
    help: '帮助中心',
    manage: '公告与帮助',
    title: '标题',
    body: '正文',
    live: '公开发布',
    draft: '草稿',
    alert: '到货时邮件提醒我一次',
    cancel: '取消到货提醒',
    add: '新增文章',
  },
  'zh-TW': {
    notice: '商城公告',
    help: '幫助中心',
    manage: '公告與幫助',
    title: '標題',
    body: '內文',
    live: '公開發佈',
    draft: '草稿',
    alert: '到貨時以電郵提醒我一次',
    cancel: '取消到貨提醒',
    add: '新增文章',
  },
  en: {
    notice: 'Announcements',
    help: 'Help center',
    manage: 'Announcements and help',
    title: 'Title',
    body: 'Body',
    live: 'Publish',
    draft: 'Draft',
    alert: 'Email me once when available',
    cancel: 'Cancel restock alert',
    add: 'New article',
  },
  ja: {
    notice: 'お知らせ',
    help: 'ヘルプ',
    manage: 'お知らせとヘルプ',
    title: 'タイトル',
    body: '本文',
    live: '公開',
    draft: '下書き',
    alert: '再入荷時に一度メールで通知',
    cancel: '再入荷通知を解除',
    add: '記事を追加',
  },
  ko: {
    notice: '공지 사항',
    help: '도움말',
    manage: '공지 및 도움말 관리',
    title: '제목',
    body: '내용',
    live: '공개',
    draft: '초안',
    alert: '재입고 시 이메일로 한 번 알림',
    cancel: '재입고 알림 취소',
    add: '새 글',
  },
};
const item = z.object({
  id: z.uuid(),
  version: z.number(),
  kind: z.enum(['notice', 'help']),
  title: z.string(),
  body: z.string(),
  published: z.boolean(),
});
const list = z.array(item);
const ok = z.object({ ok: z.literal(true) });
type Article = z.infer<typeof item>;
type Local = Props & { lang: string };
export function Articles({ slug }: { slug: string }) {
  const w = copy[document.documentElement.lang] ?? copy.en;
  const { data } = useQuery({
    queryKey: ['articles', slug],
    enabled: /^[a-z0-9][a-z0-9-]{0,47}$/.test(slug),
    queryFn: ({ signal }) => api(list, '', `/shops/${slug}/articles`, { signal }),
  });
  if (!data?.length) return null;
  return (['notice', 'help'] as const).map((kind) => {
    const group = data.filter((i) => i.kind === kind);
    return group.length ? (
      <section key={kind} style={{ overflowWrap: 'anywhere' }}>
        <h2>{w[kind]}</h2>
        {group.map((entry) => (
          <details key={entry.id}>
            <summary>{entry.title}</summary>
            <p style={{ whiteSpace: 'pre-wrap' }}>{entry.body}</p>
          </details>
        ))}
      </section>
    ) : null;
  });
}
function Editor({ session, t, lang, entry }: Local & { entry?: Article }) {
  const w = copy[lang] ?? copy.en;
  const client = useQueryClient();
  const [id, setId] = useState(() => entry?.id ?? crypto.randomUUID());
  const save = useMutation({
    mutationFn: (data: FormData) =>
      api(
        ok,
        session,
        '/manage/articles',
        post({
          id,
          version: entry?.version ?? 0,
          ...Object.fromEntries(data),
          published: data.has('published'),
        })
      ),
    onSuccess: async () => {
      if (!entry) setId(crypto.randomUUID());
      await client.invalidateQueries({ queryKey: ['articles'] });
    },
  });
  return (
    <details>
      <summary style={{ overflowWrap: 'anywhere' }}>
        {entry ? `${w[entry.kind]} · ${entry.title}${entry.published ? '' : ` · ${w.draft}`}` : w.add}
      </summary>
      <form
        key={id}
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate(new FormData(e.currentTarget));
        }}
      >
        <select name="kind" aria-label={w.manage} defaultValue={entry?.kind ?? 'notice'}>
          <option value="notice">{w.notice}</option>
          <option value="help">{w.help}</option>
        </select>
        <label>
          {w.title}
          <input name="title" required maxLength={120} defaultValue={entry?.title} />
        </label>
        <label>
          {w.body}
          <textarea name="body" rows={6} required maxLength={8000} defaultValue={entry?.body} />
        </label>
        <label>
          <input type="checkbox" name="published" defaultChecked={entry?.published} />
          {w.live}
        </label>
        <button type="submit" disabled={save.isPending}>
          {t.save}
        </button>
        <Notice t={t} result={save} />
      </form>
    </details>
  );
}
export function ManageContent(props: Local) {
  const w = copy[props.lang] ?? copy.en;
  const q = useQuery({
    queryKey: ['articles', 'manage', true],
    queryFn: ({ signal }) => api(list, props.session, '/manage/articles', { signal }),
  });
  return (
    <section style={{ gridColumn: '1/-1' }}>
      <h2>{w.manage}</h2>
      <Editor {...props} />
      {q.error && <p role="alert">{props.t[issue(q.error)]}</p>}
      {q.data?.map((entry) => (
        <Editor key={`${entry.id}:${entry.version}`} {...props} entry={entry} />
      ))}
    </section>
  );
}
export function StockAlert({ t, session, lang, sku }: Local & { sku: string }) {
  const w = copy[lang] ?? copy.en;
  const q = useQuery({
    queryKey: ['restock-alerts'],
    queryFn: ({ signal }) =>
      api(z.object({ enabled: z.boolean(), items: z.array(z.uuid()) }), session, '/restock-alerts', {
        signal,
      }),
  });
  const selected = q.data?.items.includes(sku);
  const update = useMutation({
    mutationFn: () => api(ok, session, '/restock-alerts', post({ sku, lang, subscribe: !selected })),
    onSuccess: () => q.refetch(),
  });
  if (!selected && !q.data?.enabled) return null;
  return (
    <div>
      <button className="plain" type="button" disabled={update.isPending} onClick={() => update.mutate()}>
        {selected ? w.cancel : w.alert}
      </button>
      {update.error && <p role="alert">{t[issue(update.error)]}</p>}
    </div>
  );
}
