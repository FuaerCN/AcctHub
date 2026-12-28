import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { askDecision } from './decision';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const languages = { 'zh-CN': '简体中文', 'zh-TW': '繁體中文', en: 'English', ja: '日本語', ko: '한국어' };
const labels: Record<string, string[]> = {
  'zh-CN': [
    '商品翻译',
    '当前原文',
    'AI 翻译',
    'AI 润色',
    '将商品原文发送到本店配置的 AI 服务，替换当前草稿？',
    '我已核对内容，确认发布',
    '撤回译文',
    '未配置 AI，可手动填写。',
    '已发布',
    '修改商品名称、分类或说明会撤回所有译文。',
  ],
  'zh-TW': [
    '商品翻譯',
    '目前原文',
    'AI 翻譯',
    'AI 潤飾',
    '將商品原文傳送到本店設定的 AI 服務，取代目前草稿？',
    '我已核對內容，確認發佈',
    '撤回譯文',
    '尚未設定 AI，可手動填寫。',
    '已發佈',
    '修改商品名稱、分類或說明會撤回所有譯文。',
  ],
  en: [
    'Product translations',
    'Current source',
    'AI translation',
    'AI rewrite',
    'Send the original product text to the configured AI service and replace this draft?',
    'I reviewed this copy. Publish it',
    'Unpublish',
    'AI is unavailable. Enter the text manually.',
    'Published',
    'Changing the original title, category or description unpublishes all translations.',
  ],
  ja: [
    '商品翻訳',
    '現在の原文',
    'AI 翻訳',
    'AI 校正',
    '店舗で設定した AI に商品原文を送信し、下書きを置き換えますか？',
    '内容を確認して公開',
    '翻訳を非公開にする',
    'AI 未設定。手入力できます。',
    '公開済み',
    '商品名・カテゴリー・説明を変更すると全翻訳が非公開になります。',
  ],
  ko: [
    '상품 번역',
    '현재 원문',
    'AI 번역',
    'AI 교정',
    '설정된 AI 서비스에 상품 원문을 전송하고 초안을 바꾸시겠습니까?',
    '내용 검토 후 게시',
    '게시 취소',
    'AI 미설정. 직접 입력할 수 있습니다.',
    '게시됨',
    '원본 상품명, 카테고리 또는 설명을 수정하면 모든 번역 게시가 취소됩니다.',
  ],
};
const text = z.object({ title: z.string(), category: z.string(), description: z.string() });
const info = z.object({
  revision: z.uuid(),
  source: text,
  translations: z.record(z.string(), text),
  ai: z.boolean(),
});
const path = '/manage/locales';
type Params = Props & { sku: string; lang: string; category: string; description: string };
type Copy = z.infer<typeof text>;
type Data = z.infer<typeof info>;
export function Locales(props: Params) {
  const { sku, session, lang, t } = props;
  const [open, setOpen] = useState(false);
  const [locale, setLocale] = useState(lang);
  const [title, , , , , , , , published, note] = labels[lang] ?? labels.en;
  const query = useQuery({
    queryKey: ['manage', 'locales', sku],
    enabled: open,
    queryFn: ({ signal }) => api(info, session, `${path}/${sku}`, { signal }),
    refetchOnWindowFocus: false,
  });
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      {query.error && <p role="alert">{t[issue(query.error)]}</p>}
      {query.data && (
        <>
          <small>{note}</small>
          <div className="between">
            <select value={locale} aria-label={t.language} onChange={(e) => setLocale(e.target.value)}>
              {Object.entries(languages).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                  {query.data?.translations[key] ? ` · ${published}` : ''}
                </option>
              ))}
            </select>
            <button type="button" className="plain" onClick={() => query.refetch()}>
              {t.refresh}
            </button>
          </div>
          <Editor key={`${locale}-${query.data.revision}`} {...props} locale={locale} data={query.data} />
        </>
      )}
    </details>
  );
}
function Editor({
  sku,
  session,
  t,
  lang,
  category,
  description,
  locale,
  data,
}: Params & { locale: string; data: Data }) {
  const [, source, translate, polish, send, publish, remove, manual] = labels[lang] ?? labels.en;
  const client = useQueryClient();
  const previous = data.translations[locale];
  const [value, setValue] = useState<Copy>(previous ?? data.source);
  const target = { sku, locale, revision: data.revision };
  const ai = useMutation({
    mutationFn: (task: 'translate' | 'polish') =>
      api(z.object({ translation: text }), session, `${path}/draft`, post({ ...target, task })),
    onSuccess: (result) => setValue(result.translation),
  });
  const save = useMutation({
    mutationFn: (translation: Copy | null) =>
      api(
        z.object({ ok: z.literal(true) }),
        session,
        `${path}/review`,
        post({ ...target, translation, confirmed: true })
      ),
    onSuccess: () =>
      Promise.all(['manage', 'public', 'store'].map((key) => client.invalidateQueries({ queryKey: [key] }))),
  });
  const busy = ai.isPending || save.isPending;
  return (
    <>
      <p>
        {source} · {data.source.title} · {data.source.category}
      </p>
      <small>{data.source.description}</small>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (await askDecision(`${publish} · ${languages[locale as keyof typeof languages]}`))
            save.mutate(value);
        }}
      >
        {data.ai ? (
          <div className="inline">
            <button
              disabled={busy}
              type="button"
              onClick={async () => {
                if (await askDecision(send)) ai.mutate('translate');
              }}
            >
              {translate}
            </button>
            <button
              disabled={busy}
              type="button"
              onClick={async () => {
                if (await askDecision(send)) ai.mutate('polish');
              }}
            >
              {polish}
            </button>
          </div>
        ) : (
          <small>{manual}</small>
        )}
        {ai.error && <p role="alert">{t[issue(ai.error)]}</p>}
        <label>
          {t.title}
          <input
            required
            maxLength={120}
            disabled={busy}
            value={value.title}
            onChange={(e) => setValue({ ...value, title: e.target.value })}
          />
        </label>
        <label>
          {category}
          <input
            maxLength={50}
            disabled={busy}
            value={value.category}
            onChange={(e) => setValue({ ...value, category: e.target.value })}
          />
        </label>
        <label>
          {description}
          <textarea
            maxLength={2000}
            disabled={busy}
            value={value.description}
            onChange={(e) => setValue({ ...value, description: e.target.value })}
          />
        </label>
        <div className="inline">
          <button type="submit" disabled={busy}>
            {publish}
          </button>
          {previous && (
            <button
              type="button"
              className="plain"
              disabled={busy}
              onClick={async () => {
                if (await askDecision(remove)) save.mutate(null);
              }}
            >
              {remove}
            </button>
          )}
        </div>
        <Notice t={t} result={save} />
      </form>
    </>
  );
}
