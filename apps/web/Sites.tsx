import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { askDecision, formError } from './decision';
import { Notice, type Props, post } from './fields';
import { Locales } from './Locales';
import { api, issue } from './shop';

type Words = {
  site: string;
  member: string;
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
    member: '会员价让利（毛利百分比）',
    notice: '店铺公告',
    category: '商品分类',
    description: '商品说明',
    published: '上架',
    hidden: '已下架',
    domain: '已配置域名',
  },
  'zh-TW': {
    site: '店鋪品牌',
    member: '會員價折讓（毛利百分比）',
    notice: '店鋪公告',
    category: '商品分類',
    description: '商品說明',
    published: '上架',
    hidden: '已下架',
    domain: '已設定網域',
  },
  en: {
    site: 'Store name',
    member: 'Member discount (% of margin)',
    notice: 'Announcement',
    category: 'Category',
    description: 'Description',
    published: 'Published',
    hidden: 'Unlisted',
    domain: 'Configured domains',
  },
  ja: {
    site: '店舗名',
    member: '会員割引（粗利の割合）',
    notice: 'お知らせ',
    category: 'カテゴリー',
    description: '商品説明',
    published: '公開',
    hidden: '非公開',
    domain: '設定済みドメイン',
  },
  ko: {
    site: '매장 이름',
    member: '회원 할인 (매출총이익 기준)',
    notice: '공지사항',
    category: '분류',
    description: '상품 설명',
    published: '공개',
    hidden: '비공개',
    domain: '설정된 도메인',
  },
};
const display: Record<string, string[]> = {
  'zh-CN': [
    '规格组名',
    '规格名称',
    '展示顺序（数字小的优先）',
    '精选',
    '相同组名会合并展示。每个规格单独定价和扣库存，请在商品名称中保留规格信息。两项留空可取消分组。',
    '请同时填写组名与规格名，且同组规格名不能重复。',
  ],
  'zh-TW': [
    '規格群組',
    '規格名稱',
    '顯示順序（數字小的優先）',
    '精選',
    '同名群組合併顯示。各規格獨立計價及扣庫存，請在商品名稱保留規格。兩項留空可取消分組。',
    '請同時填寫群組與規格名稱，同組規格名稱不能重複。',
  ],
  en: [
    'Variant group',
    'Option name',
    'Display order (lowest first)',
    'Featured',
    'Matching group names share a card. Each SKU keeps its price and stock. Include the option in the product title. Clear both fields to ungroup.',
    'Enter both fields and choose a unique option name within this group.',
  ],
  ja: [
    'バリエーショングループ',
    '仕様名',
    '表示順（昇順）',
    'おすすめ',
    '同じグループをまとめて表示します。価格と在庫は個別です。商品名にも仕様を含めてください。両方を空欄にすると解除できます。',
    '両方を入力してください。同グループの仕様名は重複できません。',
  ],
  ko: [
    '옵션 그룹',
    '옵션 이름',
    '표시 순서 (작은 숫자 우선)',
    '추천',
    '동일 그룹은 한 카드로 표시됩니다. 옵션별 가격과 재고는 독립적입니다. 상품명에도 옵션을 표시하세요. 두 항목을 비우면 그룹이 해제됩니다.',
    '두 항목을 모두 입력하세요. 같은 그룹 내 옵션 이름은 중복될 수 없습니다.',
  ],
};
const taxonomies: Record<string, string[]> = {
  'zh-CN': ['分类路径最多四层，例如「软件/效率/办公」。', '标签（逗号分隔，最多 12 个，每个不超过 24 字）'],
  'zh-TW': ['分類路徑最多四層，例如「軟體/效率/辦公」。', '標籤（逗號分隔，最多 12 個，每個不超過 24 字）'],
  en: [
    'Up to four levels, e.g. Software/Productivity/Office.',
    'Tags (comma-separated, up to 12, 24 characters each)',
  ],
  ja: ['最大4階層。例 ソフト/効率化/オフィス', 'タグ（カンマ区切り、12個まで、各24文字以内）'],
  ko: ['최대 4단계. 예시 소프트웨어/생산성/오피스', '태그 (쉼표 구분, 최대 12개, 각 24자 이내)'],
};
const branding: Record<string, string[]> = {
  'zh-CN': ['店铺主题', '网页标题', '网页描述', '靛蓝', '青玉', '梅紫', '赤铜'],
  'zh-TW': ['商店主題', '網頁標題', '網頁描述', '靛藍', '青玉', '梅紫', '赤銅'],
  en: ['Theme', 'Page title', 'Meta description', 'Indigo', 'Jade', 'Plum', 'Copper'],
  ja: ['テーマ', 'ページタイトル', 'ページの説明', '藍色', '翡翠色', '梅紫', '赤銅色'],
  ko: ['테마', '페이지 제목', '페이지 설명', '남색', '옥색', '자두색', '구리색'],
};
const historyLabels: Record<string, string[]> = {
  'zh-CN': ['历史版本', '恢复此版本', '确认恢复品牌、主题、公告及搜索信息？'],
  'zh-TW': ['歷史版本', '還原此版本', '確認還原品牌、主題、公告及搜尋資訊？'],
  en: ['Version history', 'Restore version', 'Restore branding, theme, notices and search metadata?'],
  ja: ['変更履歴', 'この版に戻す', 'ブランド、テーマ、お知らせ、検索情報を復元しますか？'],
  ko: ['변경 이력', '이 버전 복원', '브랜드, 테마, 공지 및 검색 정보를 복원할까요?'],
};
const priceLabels: Record<string, string> = {
  'zh-CN': '统一售价（分）',
  'zh-TW': '統一售價（分）',
  en: 'Set price (minor units)',
  ja: '一括価格（最小通貨単位）',
  ko: '일괄 가격 (최소 화폐 단위)',
};
const scheduleLabels: Record<string, string[]> = {
  'zh-CN': ['定时执行（本地时间，留空立即执行）', '待执行', '已执行', '需重新预览', '已取消'],
  'zh-TW': ['定時執行（本地時間，留空立即執行）', '待執行', '已執行', '需重新預覽', '已取消'],
  en: ['Schedule locally or leave blank to apply now', 'Scheduled', 'Applied', 'Preview again', 'Cancelled'],
  ja: ['現地時刻を指定（空欄で今すぐ実行）', '予約済み', '適用済み', '再確認が必要', 'キャンセル済み'],
  ko: ['현지 시각 예약 (비우면 즉시 실행)', '예약됨', '적용됨', '재확인 필요', '취소됨'],
};
const schema = z.object({
  schedules: z.array(
    z.object({
      id: z.uuid(),
      at: z.string(),
      published: z.boolean(),
      quantity: z.int(),
      state: z.enum(['pending', 'applied', 'stale', 'cancelled']),
    })
  ),
  history: z.array(
    z.object({
      changed: z.string(),
      snapshot: z.object({
        version: z.number(),
        brand: z.string(),
        theme: z.string(),
        announcement: z.string(),
        seoTitle: z.string(),
        seoDescription: z.string(),
      }),
    })
  ),
  slug: z.string(),
  brand: z.string(),
  theme: z.enum(['indigo', 'jade', 'plum', 'copper']).default('indigo'),
  seoTitle: z.string().default(''),
  seoDescription: z.string().default(''),
  announcement: z.string(),
  version: z.int(),
  domains: z.array(z.string()),
  offers: z.array(
    z.object({
      sku: z.uuid(),
      title: z.string(),
      cover: z.string(),
      description: z.string(),
      version: z.int(),
      category: z.string(),
      tags: z.array(z.string()),
      memberBps: z.number(),
      family: z.string(),
      variant: z.string(),
      priority: z.number(),
      featured: z.boolean(),
      published: z.boolean(),
    })
  ),
});
const path = '/manage/site';
type Info = Props & { lang: string };
export function Sites({ session, t, lang }: Info) {
  const [familyLabel, variantLabel, priorityLabel, featuredLabel, instructions, invalid] =
    display[lang] ?? display.en;
  const [theme, title, description, ...colors] = branding[lang] ?? branding.en;
  const [categoryHint, tagsLabel] = taxonomies[lang] ?? taxonomies.en;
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
  const [history, restore, confirmRestore] = historyLabels[lang] ?? historyLabels.en;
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
          {data.history.length > 0 && (
            <details>
              <summary>
                {history} · {data.history.length}
              </summary>
              {data.history.map(({ snapshot: s, changed }) => (
                <article key={s.version} className="space-y-2 break-words">
                  <strong>
                    #{s.version} · {s.brand || data.slug}
                  </strong>
                  <small>
                    {new Date(changed).toLocaleString(lang)} · {theme} ·{' '}
                    {colors[['indigo', 'jade', 'plum', 'copper'].indexOf(s.theme)]}
                  </small>
                  <p className="whitespace-pre-wrap">{s.announcement || '—'}</p>
                  <p>
                    {title} · {s.seoTitle || '—'}
                  </p>
                  <p>
                    {description} · {s.seoDescription || '—'}
                  </p>
                  <button
                    type="button"
                    disabled={update.isPending}
                    onClick={async () => {
                      if (await askDecision(confirmRestore))
                        update.mutate({ ...s, type: 'brand', version: data.version });
                    }}
                  >
                    {restore}
                  </button>
                </article>
              ))}
            </details>
          )}
          <form
            key={data.version}
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              update.mutate({
                type: 'brand',
                brand: f.get('brand'),
                theme: f.get('theme'),
                seoTitle: f.get('seoTitle'),
                seoDescription: f.get('seoDescription'),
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
              {theme}
              <select name="theme" defaultValue={data.theme}>
                {['indigo', 'jade', 'plum', 'copper'].map((color, index) => (
                  <option key={color} value={color}>
                    {colors[index]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {title}
              <input
                name="seoTitle"
                maxLength={80}
                placeholder={data.brand || data.slug}
                defaultValue={data.seoTitle}
              />
            </label>
            <label>
              {description}
              <textarea name="seoDescription" maxLength={200} defaultValue={data.seoDescription} />
            </label>
            <label>
              {w.notice}
              <textarea name="announcement" maxLength={1200} defaultValue={data.announcement} />
            </label>
            <button type="submit" disabled={update.isPending}>
              {t.save}
            </button>
          </form>
          <Batch schedules={data.schedules} session={session} t={t} lang={lang} offers={data.offers} />
          <datalist id="display-families">
            {[...new Set(data.offers.map((o) => o.family).filter(Boolean))].map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {data.offers.map((o) => (
            <details key={o.sku}>
              <summary>
                {o.featured ? '★ ' : ''}
                {o.title} {o.variant} · {o.published ? w.published : w.hidden}
              </summary>
              <form
                key={o.version}
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  if (!f.has('cover')) return;
                  const family = String(f.get('family')).trim(),
                    variant = String(f.get('variant')).trim();
                  if (
                    Boolean(family) !== Boolean(variant) ||
                    (family &&
                      data.offers.some(
                        (item) =>
                          item.sku !== o.sku &&
                          item.family === family &&
                          item.variant.toLowerCase() === variant.toLowerCase()
                      ))
                  ) {
                    formError(e.currentTarget, invalid);
                    return;
                  }
                  update.mutate({
                    type: 'product',
                    family,
                    variant,
                    priority: Number(f.get('priority')),
                    featured: f.has('featured'),
                    version: o.version,
                    sku: o.sku,
                    category: f.get('category'),
                    tags: String(f.get('tags'))
                      .split(/[,，]/u)
                      .map((s) => s.trim())
                      .filter(Boolean),
                    cover: f.get('cover'),
                    description: f.get('description'),
                    memberBps: Math.round(Number(f.get('member')) * 100),
                    published: f.has('published'),
                  });
                }}
              >
                <label>
                  {w.member}
                  <input
                    type="number"
                    min={0}
                    max={100}
                    name="member"
                    step=".01"
                    defaultValue={o.memberBps / 100}
                    required
                  />
                </label>
                <label>
                  {w.category}
                  <input name="category" maxLength={50} defaultValue={o.category} />
                </label>
                <small>{categoryHint}</small>
                <label>
                  {tagsLabel}
                  <input name="tags" defaultValue={o.tags.join(', ')} maxLength={310} />
                </label>
                <small>{instructions}</small>
                <div className="inline">
                  <label>
                    {familyLabel}
                    <input list="display-families" name="family" maxLength={60} defaultValue={o.family} />
                  </label>
                  <label>
                    {variantLabel}
                    <input name="variant" maxLength={50} defaultValue={o.variant} />
                  </label>
                </div>
                <label>
                  {priorityLabel}
                  <input
                    type="number"
                    required
                    min={0}
                    max={9999}
                    name="priority"
                    defaultValue={o.priority}
                  />
                </label>
                <label>
                  <input
                    style={{ width: 'auto' }}
                    type="checkbox"
                    name="featured"
                    defaultChecked={o.featured}
                  />{' '}
                  {featuredLabel}
                </label>
                <Cover lang={lang} initial={o.cover} />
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
const bulkLabels: Record<string, string[]> = {
  'zh-CN': [
    '批量上下架',
    '选择筛选结果',
    '清空',
    '上架',
    '下架',
    '预检库存',
    '待变更',
    '维持现状',
    '库存或销售规则不一致',
    '有拼团进行中',
    '每批最多 100 件商品。零库存上架会显示售罄，专属商品仍按专属规则销售。',
    '确认整批操作',
  ],
  'zh-TW': [
    '批次上下架',
    '選擇篩選結果',
    '清空',
    '上架',
    '下架',
    '預檢庫存',
    '待變更',
    '維持現狀',
    '庫存或銷售規則不一致',
    '有拼團進行中',
    '每批最多 100 件商品。零庫存上架會顯示售罄，專屬商品仍按專屬規則銷售。',
    '確認整批操作',
  ],
  en: [
    'Bulk publishing',
    'Select results',
    'Clear',
    'Publish',
    'Unlist',
    'Check inventory',
    'Changes',
    'Unchanged',
    'Inventory or rule mismatch',
    'Group in progress',
    'Up to 100 products. Empty stock is shown as sold out. Special sales retain their rules.',
    'Confirm batch',
  ],
  ja: [
    '一括公開設定',
    '検索結果を選択',
    '解除',
    '公開',
    '非公開',
    '在庫を確認',
    '変更件数',
    '変更なし',
    '在庫または販売ルールの不整合',
    '共同購入進行中',
    '最大100件です。在庫ゼロは売り切れ表示になり、限定商品には専用ルールが適用されます。',
    '一括操作を確定',
  ],
  ko: [
    '일괄 게시',
    '검색 결과 선택',
    '초기화',
    '게시',
    '게시 취소',
    '재고 확인',
    '변경 예정',
    '변경 없음',
    '재고 또는 판매 규칙 불일치',
    '공동 구매 진행 중',
    '한 번에 최대 100개입니다. 재고 없음은 품절로 표시되며 전용 상품은 기존 규칙을 유지합니다.',
    '일괄 작업 확인',
  ],
};
const report = z.object({
  changed: z.number(),
  blocked: z.boolean(),
  items: z.array(
    z.object({
      sku: z.uuid(),
      available: z.number(),
      price: z.string(),
      changed: z.boolean(),
      restricted: z.boolean(),
      groupOpen: z.boolean(),
      invalidCards: z.boolean(),
      belowCost: z.boolean(),
      invalidRule: z.boolean(),
    })
  ),
});
type BatchInput = {
  schedule?: { at: string; id: string };
  published?: boolean;
  price?: string;
  apply: boolean;
  items: { sku: string; version: number }[];
};
function Batch({
  session,
  t,
  lang,
  offers,
  schedules,
}: Info & { schedules: z.infer<typeof schema>['schedules']; offers: z.infer<typeof schema>['offers'] }) {
  const [title, select, clear, show, hide, check, total, same, anomaly, group, help, confirm] =
    bulkLabels[lang] ?? bulkLabels.en;
  const w = words[lang] ?? words.en;
  const client = useQueryClient();
  const [filter, setFilter] = useState('');
  const [when, setWhen] = useState('');
  const [schedule, pending, applied, staleLabel, cancelled] = scheduleLabels[lang] ?? scheduleLabels.en;
  const cancel = useMutation({
    mutationFn: (id: string) =>
      api(z.object({ ok: z.literal(true) }), session, `${path}/batch/${id}`, { method: 'DELETE' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['manage', 'site'] }),
  });
  const [mode, setMode] = useState('false');
  const [price, setPrice] = useState('');
  const pricing = mode === 'price';
  const priceLabel = priceLabels[lang] ?? priceLabels.en;
  const [selected, setSelected] = useState<string[]>([]);
  const run = useMutation({
    mutationFn: (input: BatchInput) => api(report, session, `${path}/batch`, post(input)),
    onSuccess: async (_, input) => {
      if (!input.apply) return;
      setWhen('');
      setSelected([]);
      await Promise.all(
        ['manage', 'public', 'store', 'groups', 'pricing', 'bundles'].map((key) =>
          client.invalidateQueries({ queryKey: [key] })
        )
      );
    },
  });
  const bySku = new Map(offers.map((o) => [o.sku, o]));
  const found = offers.filter((o) =>
    [o.sku, o.category, o.title, o.family, o.variant, ...o.tags].some((field) =>
      field.toLowerCase().includes(filter.trim().toLowerCase())
    )
  );
  function change(next: string[]) {
    run.reset();
    setSelected(next);
  }
  const preview = run.variables?.apply ? undefined : run.data;
  const stale = run.variables?.items.some((row) => bySku.get(row.sku)?.version !== row.version);
  const action = pricing ? priceLabel : mode === 'true' ? show : hide;
  return (
    <details>
      <summary>{title}</summary>
      <p>{help}</p>
      <input
        type="search"
        placeholder={t.search}
        aria-label={t.search}
        value={filter}
        disabled={run.isPending}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="inline">
        <button
          className="plain"
          type="button"
          disabled={run.isPending || !found.length || found.length > 100}
          onClick={() => change(found.map((o) => o.sku))}
        >
          {select} · {found.length}
        </button>
        <button className="plain" type="button" disabled={run.isPending} onClick={() => change([])}>
          {clear} · {selected.length}
        </button>
      </div>
      <div style={{ maxHeight: 240, overflowY: 'auto' }}>
        {found.map((o) => (
          <label key={o.sku} style={{ display: 'block', overflowWrap: 'anywhere' }}>
            <input
              type="checkbox"
              style={{ width: 'auto' }}
              checked={selected.includes(o.sku)}
              disabled={run.isPending || (!selected.includes(o.sku) && selected.length >= 100)}
              onChange={(e) =>
                change(e.target.checked ? [...selected, o.sku] : selected.filter((sku) => sku !== o.sku))
              }
            />{' '}
            {o.title} {o.variant} · {o.published ? w.published : w.hidden} · {o.sku.slice(0, 8)}
          </label>
        ))}
      </div>
      {pricing ? (
        <label>
          {priceLabel}
          <input
            inputMode="numeric"
            value={price}
            disabled={run.isPending}
            onChange={(e) => {
              setPrice(e.target.value);
              run.reset();
            }}
          />
        </label>
      ) : (
        <label>
          {schedule}
          <input
            type="datetime-local"
            value={when}
            disabled={run.isPending}
            onChange={(e) => {
              setWhen(e.target.value);
              run.reset();
            }}
          />
        </label>
      )}
      <Notice t={t} result={cancel} />
      {schedules.map((s) => (
        <p key={s.id}>
          {new Date(s.at).toLocaleString(lang)} · {s.published ? show : hide} × {s.quantity} ·{' '}
          {{ pending, applied, stale: staleLabel, cancelled }[s.state]}{' '}
          {s.state === 'pending' && (
            <button type="button" disabled={cancel.isPending} onClick={() => cancel.mutate(s.id)}>
              {t.cancel}
            </button>
          )}
        </p>
      ))}
      <div className="inline">
        <select
          aria-label={title}
          value={mode}
          disabled={run.isPending}
          onChange={(e) => {
            run.reset();
            setMode(e.target.value);
            setWhen('');
          }}
        >
          <option value="false">{hide}</option>
          <option value="true">{show}</option>
          <option value="price">{priceLabel}</option>
        </select>
        <button
          type="button"
          disabled={
            run.isPending ||
            !selected.length ||
            (pricing && !/^[1-9]\d{0,7}$/.test(price)) ||
            (!!when && !(Date.parse(when) > Date.now()))
          }
          onClick={() =>
            run.mutate({
              ...(pricing ? { price } : { published: mode === 'true' }),
              schedule: when ? { at: new Date(when).toISOString(), id: crypto.randomUUID() } : undefined,
              apply: false,
              items: selected.map((sku) => ({ sku, version: bySku.get(sku)?.version ?? 0 })),
            })
          }
        >
          {check} · {selected.length}
        </button>
      </div>
      {run.isPending && <p>{t.busy}</p>}
      {run.error && <p role="alert">{t[issue(run.error)]}</p>}
      {run.variables?.apply && run.isSuccess && (
        <p role="status">
          {t.saved} · {run.data.changed}
        </p>
      )}
      {preview && (
        <>
          <h3>
            {action} · {total} {preview.changed}
          </h3>
          <div style={{ maxHeight: 240, overflowY: 'auto' }}>
            {preview.items.map((r) => (
              <p key={r.sku}>
                {bySku.get(r.sku)?.title} · {r.sku.slice(0, 8)} · {r.changed ? action : same} · {t.stock}{' '}
                {r.available}{' '}
                {pricing && (
                  <strong>
                    {' '}
                    · {r.price} → {price}
                  </strong>
                )}
                {!r.available && ` · ${t.SOLD_OUT}`}
                {r.restricted && ` · ${t.pricingTitle}`}
                {r.groupOpen && ` · ${group}`}
                {r.belowCost && <strong> · {t.BELOW_COST}</strong>}
                {(r.invalidCards || r.invalidRule) && <strong> · {anomaly}</strong>}
              </p>
            ))}
          </div>
          {stale && <p role="alert">{t.STALE}</p>}
          {preview.blocked && <p role="alert">{anomaly}</p>}
          <button
            type="button"
            disabled={run.isPending || stale || preview.blocked || preview.changed === 0}
            onClick={async () => {
              if (run.variables && (await askDecision(`${confirm} · ${action} × ${preview.changed} ${when}`)))
                run.mutate({ ...run.variables, apply: true });
            }}
          >
            {confirm} · {action}
          </button>
        </>
      )}
    </details>
  );
}

function Cover({ initial, lang }: { initial: string; lang: string }) {
  const [value, set] = useState(initial),
    [pending, busy] = useState(false),
    [error, fail] = useState(false);
  const [label, remove, invalid] = [
    ['商品封面', '移除封面', '请选择 4 MB 以内的 PNG、JPEG 或 WebP 图片'],
    ['商品封面', '移除封面', '請選擇 4 MB 以內的 PNG、JPEG 或 WebP 圖片'],
    ['Product cover', 'Remove cover', 'Choose a PNG, JPEG or WebP up to 4 MB'],
    ['商品画像', '画像を削除', '4 MB 以下の PNG、JPEG、WebP を選択してください'],
    ['상품 표지', '표지 삭제', '4 MB 이하의 PNG, JPEG 또는 WebP를 선택하세요'],
  ][Math.max(0, ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].indexOf(lang))];
  return (
    <div>
      <label>
        {label}
        <input
          type="file"
          accept="image/png,image/jpeg,image/webp"
          disabled={pending}
          onChange={async (e) => {
            const file = e.currentTarget.files?.[0];
            if (!file) return;
            e.currentTarget.value = '';
            busy(true);
            fail(false);
            try {
              if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 4194304)
                throw Error();
              const image = await createImageBitmap(file, { resizeWidth: 192, resizeQuality: 'high' });
              try {
                const edge = Math.min(image.width, image.height);
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 96;
                const ctx = canvas.getContext('2d');
                if (!ctx) throw Error();
                ctx.drawImage(
                  image,
                  (image.width - edge) / 2,
                  (image.height - edge) / 2,
                  edge,
                  edge,
                  0,
                  0,
                  96,
                  96
                );
                for (const q of [0.86, 0.65, 0.4, 0.2]) {
                  const src = canvas.toDataURL('image/webp', q);
                  if (src.startsWith('data:image/webp;') && src.length <= 5600) {
                    set(src);
                    return;
                  }
                }
                throw Error();
              } finally {
                image.close();
              }
            } catch {
              fail(true);
            } finally {
              busy(false);
            }
          }}
        />
      </label>
      {pending ? <progress /> : <input type="hidden" name="cover" value={value} />}
      {error && <p role="alert">{invalid}</p>}
      {value && (
        <div className="inline">
          <img alt={label} src={value} width="64" height="64" style={{ borderRadius: 12 }} />
          <button type="button" className="plain" disabled={pending} onClick={() => set('')}>
            {remove}
          </button>
        </div>
      )}
    </div>
  );
}
