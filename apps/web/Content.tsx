import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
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
const editing: Record<string, [string, string, string, string]> = {
  'zh-CN': ['实时预览', '弹出公告（仅显示最新一条）', '关闭此版本', '标题 · 列表 · 粗体 · 代码'],
  'zh-TW': ['即時預覽', '彈出公告（僅顯示最新一則）', '關閉此版本', '標題 · 清單 · 粗體 · 程式碼'],
  en: [
    'Live preview',
    'Pop up this notice (latest only)',
    'Dismiss this version',
    'Heading · List · Bold · Code',
  ],
  ja: ['プレビュー', 'ポップアップ表示（最新のみ）', 'この版を閉じる', '見出し · リスト · 太字 · コード'],
  ko: ['실시간 미리보기', '팝업으로 표시 (최신 공지만)', '이 버전 닫기', '제목 · 목록 · 굵게 · 코드'],
};
// 仅解析封闭的文本标记，HTML、链接和图片均按文字输出。
function inline(source: string) {
  const nodes: ReactNode[] = [];
  let start = 0;
  for (const match of source.matchAll(/\*\*([^*]+)\*\*|`([^`]+)`/g)) {
    nodes.push(
      source.slice(start, match.index),
      match[1] ? (
        <strong style={{ display: 'inline', fontSize: 'inherit', letterSpacing: 'normal' }} key={match.index}>
          {match[1]}
        </strong>
      ) : (
        <code
          style={{ display: 'inline', fontSize: 'inherit', color: 'inherit', background: '#8594ad30' }}
          key={match.index}
        >
          {match[2]}
        </code>
      )
    );
    start = match.index + match[0].length;
  }
  nodes.push(source.slice(start));
  return nodes;
}
function Markdown({ value }: { value: string }) {
  const nodes: ReactNode[] = [];
  const lines = value.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('- ')) {
      const list: ReactNode[] = [];
      while (lines[i]?.startsWith('- ')) {
        list.push(<li key={i}>{inline(lines[i].slice(2))}</li>);
        i++;
      }
      nodes.push(<ul key={i - 1}>{list}</ul>);
      i--;
    } else if (line.startsWith('# ')) nodes.push(<h3 key={i}>{inline(line.slice(2))}</h3>);
    else if (line.startsWith('## ')) nodes.push(<h4 key={i}>{inline(line.slice(3))}</h4>);
    else nodes.push(<div key={i}>{line ? inline(line) : <br />}</div>);
  }
  return <div style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', lineHeight: 1.65 }}>{nodes}</div>;
}
const item = z.object({
  id: z.uuid(),
  version: z.number(),
  kind: z.enum(['notice', 'help']),
  title: z.string(),
  body: z.string(),
  published: z.boolean(),
  popup: z.boolean(),
});
const list = z.array(item);
const ok = z.object({ ok: z.literal(true) });
type Article = z.infer<typeof item>;
type Local = Props & { lang: string };
function Popup({ entry, slug }: { entry: Article; slug: string }) {
  const key = `accthub.notice.${slug}.${entry.id}`;
  const version = String(entry.version);
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem(key) === version;
    } catch {
      return false;
    }
  });
  if (closed) return null;
  const dismiss = () => {
    setClosed(true);
    try {
      localStorage.setItem(key, version);
    } catch {
      /* 禁用存储时，本次仍可关闭。 */
    }
  };
  return (
    <dialog
      open
      aria-label={entry.title}
      style={{
        position: 'relative',
        color: '#1a253f',
        margin: '16px auto',
        width: '100%',
        overflowWrap: 'anywhere',
        borderTop: '4px solid var(--blue)',
        boxShadow: '0 12px 32px #14215317',
      }}
    >
      <div className="between" style={{ flexWrap: 'wrap' }}>
        <h2>{entry.title}</h2>
        <button className="plain" type="button" onClick={dismiss}>
          {(editing[document.documentElement.lang] ?? editing.en)[2]}
        </button>
      </div>
      <div style={{ maxHeight: '28vh', overflow: 'auto' }}>
        <Markdown value={entry.body} />
      </div>
    </dialog>
  );
}
export function Articles({ slug }: { slug: string }) {
  const w = copy[document.documentElement.lang] ?? copy.en;
  const { data } = useQuery({
    queryKey: ['articles', slug],
    enabled: /^[a-z0-9][a-z0-9-]{0,47}$/.test(slug),
    queryFn: ({ signal }) => api(list, '', `/shops/${slug}/articles`, { signal }),
  });
  if (!data?.length) return null;
  const popup = data.find((a) => a.popup && a.kind === 'notice');
  return (
    <>
      {popup && <Popup key={`${slug}:${popup.id}:${popup.version}`} entry={popup} slug={slug} />}
      {(['notice', 'help'] as const).map((kind) => {
        const group = data.filter((i) => i.kind === kind);
        return group.length ? (
          <section key={kind} style={{ overflowWrap: 'anywhere' }}>
            <h2>{w[kind]}</h2>
            {group.map((entry) => (
              <details key={entry.id}>
                <summary style={{ color: 'inherit' }}>{entry.title}</summary>
                <Markdown value={entry.body} />
              </details>
            ))}
          </section>
        ) : null;
      })}
    </>
  );
}
function Editor({ session, t, lang, entry }: Local & { entry?: Article }) {
  const w = copy[lang] ?? copy.en;
  const client = useQueryClient();
  const [preview, popup, , hint] = editing[lang] ?? editing.en;
  const [body, setBody] = useState(entry?.body ?? '');
  const [notice, setNotice] = useState(entry?.kind !== 'help');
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
          popup: data.has('popup'),
        })
      ),
    onSuccess: async () => {
      if (!entry) {
        setId(crypto.randomUUID());
        setNotice(true);
        setBody('');
      }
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
        <select
          name="kind"
          onChange={(e) => setNotice(e.currentTarget.value === 'notice')}
          aria-label={w.manage}
          defaultValue={entry?.kind ?? 'notice'}
        >
          <option value="notice">{w.notice}</option>
          <option value="help">{w.help}</option>
        </select>
        <label>
          {w.title}
          <input name="title" required maxLength={120} defaultValue={entry?.title} />
        </label>
        <label>
          {w.body}
          <textarea
            name="body"
            rows={6}
            required
            maxLength={8000}
            value={body}
            onChange={(e) => setBody(e.currentTarget.value)}
          />{' '}
          <small>
            {hint}
            <br /># … · - … · **…** · `…`
          </small>
        </label>
        {body && (
          <section>
            <h3>{preview}</h3>
            <Markdown value={body} />
          </section>
        )}
        {notice && (
          <label>
            <input type="checkbox" name="popup" defaultChecked={entry?.popup} />
            {popup}
          </label>
        )}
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
