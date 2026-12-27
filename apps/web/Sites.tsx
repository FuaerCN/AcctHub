import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { Notice, type Props } from './fields';
import { Locales } from './Locales';
import { api, issue } from './shop';

type Words = {
  site: string;
  notice: string;
  category: string;
  description: string;
  published: string;
  hidden: string;
  domain: string;
};
const words: Record<string, Words> = {
  'zh-CN': {
    site: '店铺品牌',
    notice: '店铺公告',
    category: '商品分类',
    description: '商品说明',
    published: '上架',
    hidden: '已下架',
    domain: '已配置域名',
  },
  'zh-TW': {
    site: '店鋪品牌',
    notice: '店鋪公告',
    category: '商品分類',
    description: '商品說明',
    published: '上架',
    hidden: '已下架',
    domain: '已設定網域',
  },
  en: {
    site: 'Store name',
    notice: 'Announcement',
    category: 'Category',
    description: 'Description',
    published: 'Published',
    hidden: 'Unlisted',
    domain: 'Configured domains',
  },
  ja: {
    site: '店舗名',
    notice: 'お知らせ',
    category: 'カテゴリー',
    description: '商品説明',
    published: '公開',
    hidden: '非公開',
    domain: '設定済みドメイン',
  },
  ko: {
    site: '매장 이름',
    notice: '공지사항',
    category: '분류',
    description: '상품 설명',
    published: '공개',
    hidden: '비공개',
    domain: '설정된 도메인',
  },
};
const schema = z.object({
  slug: z.string(),
  brand: z.string(),
  announcement: z.string(),
  version: z.int(),
  domains: z.array(z.string()),
  offers: z.array(
    z.object({
      sku: z.uuid(),
      title: z.string(),
      description: z.string(),
      version: z.int(),
      category: z.string(),
      published: z.boolean(),
    })
  ),
});
const path = '/manage/site';
type Info = Props & { lang: string };
export function Sites({ session, t, lang }: Info) {
  const w = words[lang] ?? words.en;
  const client = useQueryClient();
  const site = useQuery({
    queryKey: ['manage', 'site'],
    queryFn: ({ signal }) => api(schema, session, path, { signal }),
  });
  const update = useMutation({
    mutationFn: (data: unknown) =>
      api(z.object({ ok: z.literal(true) }), session, path, { method: 'PATCH', body: JSON.stringify(data) }),
    onSuccess: () =>
      Promise.all(
        ['manage', 'public', 'store', 'groups'].map((key) => client.invalidateQueries({ queryKey: [key] }))
      ),
  });
  const data = site.data;
  return (
    <article>
      <div className="between">
        <h2>{w.site}</h2>
        <button type="button" className="plain" disabled={site.isFetching} onClick={() => site.refetch()}>
          {t.refresh}
        </button>
      </div>
      {site.error && <p role="alert">{t[issue(site.error)]}</p>}
      {data && (
        <>
          <small>
            {w.domain} · {data.domains.join(', ') || '—'}
          </small>
          <form
            key={data.version}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              update.mutate({
                type: 'brand',
                brand: f.get('brand'),
                announcement: f.get('announcement'),
                version: data.version,
              });
            }}
          >
            <label>
              {w.site}
              <input name="brand" maxLength={80} placeholder={data.slug} defaultValue={data.brand} />
            </label>
            <label>
              {w.notice}
              <textarea name="announcement" maxLength={1200} defaultValue={data.announcement} />
            </label>
            <button type="submit" disabled={update.isPending}>
              {t.save}
            </button>
          </form>
          {data.offers.map((o) => (
            <details key={o.sku}>
              <summary>
                {o.title} · {o.published ? w.published : w.hidden}
              </summary>
              <form
                key={o.version}
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  update.mutate({
                    type: 'product',
                    version: o.version,
                    sku: o.sku,
                    category: f.get('category'),
                    description: f.get('description'),
                    published: f.has('published'),
                  });
                }}
              >
                <label>
                  {w.category}
                  <input name="category" maxLength={50} defaultValue={o.category} />
                </label>
                <label>
                  {w.description}
                  <textarea name="description" maxLength={2000} defaultValue={o.description} />
                </label>
                <label>
                  <input
                    style={{ width: 'auto' }}
                    type="checkbox"
                    name="published"
                    defaultChecked={o.published}
                  />{' '}
                  {w.published}
                </label>
                <button type="submit" disabled={update.isPending}>
                  {t.save}
                </button>
              </form>
              <Locales
                t={t}
                session={session}
                sku={o.sku}
                lang={lang}
                category={w.category}
                description={w.description}
              />
            </details>
          ))}
        </>
      )}
      <Notice t={t} result={update} />
    </article>
  );
}
