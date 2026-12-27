import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { type Props, post } from './fields';
import { api, issue } from './shop';

type Words = {
  auto: string;
  title: string;
  none: string;
  source: string;
  to: string;
  buy: string;
  check: string;
  ask: string;
  unknown: string;
  imported: string;
  rejected: string;
  review: string;
  match: string;
};
const labels: Record<string, Words> = {
  'zh-CN': {
    auto: '按优先级选择有货的同价来源',
    title: '上游采购',
    none: '未配置上游。',
    source: '选择采购源',
    to: '入库商品',
    buy: '采购一张',
    check: '按原号核对',
    ask: '确认扣减上游余额并购入一张卡密？',
    unknown: '结果未确认，请查单，勿重新采购',
    imported: '已入库',
    rejected: '上游拒绝',
    review: '需人工核查',
    match: '仅可入库到成本相同的卡密商品。',
  },
  'zh-TW': {
    auto: '按優先順序選擇有貨的同價來源',
    title: '上游採購',
    none: '未設定上游。',
    source: '選擇來源',
    to: '入庫商品',
    buy: '採購一張',
    check: '以原編號核對',
    ask: '確認扣減上游餘額並購入一張卡密？',
    unknown: '結果未確認，請查單，勿重新採購',
    imported: '已入庫',
    rejected: '上游拒絕',
    review: '需人工核查',
    match: '僅可入庫到成本相同的卡密商品。',
  },
  en: {
    auto: 'First available supplier at matching cost',
    title: 'Supplier purchases',
    none: 'No supplier configured.',
    source: 'Supplier',
    to: 'Local product',
    buy: 'Buy one',
    check: 'Check original order',
    ask: 'Spend supplier balance to buy one code?',
    unknown: 'Unconfirmed. Check the order before buying again.',
    imported: 'Imported',
    rejected: 'Rejected',
    review: 'Needs review',
    match: 'Select a local card product with the same unit cost.',
  },
  ja: {
    auto: '同額で在庫のある仕入先を優先順で選択',
    title: '仕入れ',
    none: '仕入先が未設定です。',
    source: '仕入先',
    to: '入庫先',
    buy: '1件購入',
    check: '元の注文を確認',
    ask: '仕入先の残高でコードを1件購入しますか？',
    unknown: '未確定。再購入せず注文を確認してください。',
    imported: '入庫済み',
    rejected: '拒否',
    review: '要確認',
    match: '原価が同じカード商品を選択してください。',
  },
  ko: {
    auto: '동일 가격 및 재고가 있는 공급처 우선순위 선택',
    title: '공급처 구매',
    none: '공급처가 없습니다.',
    source: '공급처',
    to: '입고 상품',
    buy: '한 장 구매',
    check: '기존 주문 확인',
    ask: '공급처 잔액으로 코드 한 장을 구매할까요?',
    unknown: '확인 필요. 재구매하지 말고 주문을 확인하세요.',
    imported: '입고 완료',
    rejected: '거절됨',
    review: '검토 필요',
    match: '원가가 같은 카드 상품만 선택할 수 있습니다.',
  },
};
const state = z.enum(['unknown', 'imported', 'rejected', 'review']);
const result = z.object({ requestId: z.uuid(), state });
const overview = z.object({
  routes: z.array(z.object({ sku: z.uuid(), choices: z.array(z.object({ source: z.string() })) })),
  sources: z.array(z.string()),
  local: z.array(z.object({ sku: z.uuid(), title: z.string(), cost: z.string() })),
  orders: z.array(
    result.extend({
      source: z.string(),
      remoteSku: z.uuid(),
      sku: z.uuid(),
      cents: z.string(),
      remoteRequest: z.uuid(),
    })
  ),
});
const products = z.array(
  z.object({ sku: z.uuid(), title: z.string(), price: z.string(), available: z.number() })
);
const money = (cents: string) => `¥${formatCny(BigInt(cents))}`;
type Cmd = { requestId: string; sku: string; remoteSku: string; source: string; cents: string };
export function Upstream({ session, t, lang }: Props & { lang: string }) {
  const w = labels[lang] ?? labels.en;
  const [provider, setProvider] = useState('');
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['upstream'],
    queryFn: ({ signal }) => api(overview, session, '/upstream', { signal }),
  });
  const source = provider || list.data?.sources[0] || '';
  const remote = useQuery({
    queryKey: ['upstream', 'products', source],
    enabled: !!source,
    queryFn: ({ signal }) => api(products, session, `/upstream/products/${source}`, { signal }),
  });
  const action = useMutation({
    mutationFn: (cmd: Cmd | Pick<Cmd, 'requestId' | 'sku' | 'cents'> | string) =>
      typeof cmd === 'string'
        ? api(result, session, `/upstream/${cmd}/recover`, { method: 'POST' })
        : api(result, session, 'source' in cmd ? '/upstream' : '/upstream/route', post(cmd)),
    onSettled: async () => {
      await Promise.all(
        ['upstream', 'manage', 'store', 'finance'].map((key) => client.invalidateQueries({ queryKey: [key] }))
      );
    },
  });
  const data = list.data;
  const error = action.error ?? list.error ?? remote.error;
  return (
    <article>
      <h2>{w.title}</h2>
      {error && <p role="alert">{t[issue(error)]}</p>}
      <button
        type="button"
        className="plain"
        onClick={() => client.invalidateQueries({ queryKey: ['upstream'] })}
      >
        {t.refresh}
      </button>
      {data &&
        (!data.sources.length ? (
          <p>{w.none}</p>
        ) : (
          <>
            {data.routes.map(({ sku, choices }) => {
              const item = data.local.find((i) => i.sku === sku);
              if (!item) return null;
              const label = [item.title, money(item.cost), choices.map((c) => c.source).join(' → ')].join(
                ' · '
              );
              const held = data.orders.some(
                (o) => o.sku === sku && (o.state === 'unknown' || o.state === 'review')
              );
              return (
                <article key={sku}>
                  <strong>{w.auto}</strong>
                  <p>{label}</p>
                  <button
                    type="button"
                    disabled={action.isPending || held || !!list.error}
                    onClick={() => {
                      if (window.confirm([w.ask, label].join('\n')))
                        action.mutate({ sku, cents: item.cost, requestId: crypto.randomUUID() });
                    }}
                  >
                    {w.buy}
                  </button>
                </article>
              );
            })}
            <label>
              {w.source}
              <select
                disabled={action.isPending}
                value={source}
                onChange={(e) => setProvider(e.target.value)}
              >
                {data.sources.map((id) => (
                  <option key={id}>{id}</option>
                ))}
              </select>
            </label>
            <small>{w.match}</small>
            {remote.data?.map((p) => {
              const targets = data.local.filter((l) => l.cost === p.price);
              const pending = data.orders.some(
                (o) =>
                  o.source === source &&
                  o.remoteSku === p.sku &&
                  (o.state === 'unknown' || o.state === 'review')
              );
              return (
                <form
                  key={p.sku}
                  onSubmit={(e) => {
                    e.preventDefault();
                    const sku = String(new FormData(e.currentTarget).get('sku'));
                    if (
                      !action.isPending &&
                      window.confirm(
                        `${w.ask}\n${p.title} · ${money(p.price)} → ${targets.find((v) => v.sku === sku)?.title}`
                      )
                    )
                      action.mutate({
                        sku,
                        remoteSku: p.sku,
                        source,
                        cents: p.price,
                        requestId: crypto.randomUUID(),
                      });
                  }}
                >
                  <b>
                    {p.title} · {money(p.price)} × {p.available}
                  </b>
                  <label>
                    {w.to}
                    <select required name="sku">
                      {targets.map((l) => (
                        <option key={l.sku} value={l.sku}>
                          {l.title} · {l.sku.slice(-8)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="submit"
                    disabled={
                      !p.available ||
                      !targets.length ||
                      pending ||
                      action.isPending ||
                      !!remote.error ||
                      !!list.error
                    }
                  >
                    {w.buy}
                  </button>
                </form>
              );
            })}
          </>
        ))}
      {action.isPending && <p role="status">{t.busy}</p>}
      {action.data && <p role="status">{w[action.data.state]}</p>}
      {data?.orders.map((o) => (
        <details key={o.requestId}>
          <summary>
            {o.source} · {data.local.find((l) => l.sku === o.sku)?.title} · {money(o.cents)} · {w[o.state]}
          </summary>
          <small>{o.remoteRequest}</small>
          {(o.state === 'unknown' || o.state === 'review') && (
            <button type="button" disabled={action.isPending} onClick={() => action.mutate(o.requestId)}>
              {w.check}
            </button>
          )}
        </details>
      ))}
    </article>
  );
}
