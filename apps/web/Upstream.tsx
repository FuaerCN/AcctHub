import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { z } from 'zod';
import { formatCny } from '../../packages/money';
import { askDecision } from './decision';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

type Words = {
  retry: string;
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
    retry: '明确拒单后，允许切换一次同价同规格来源',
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
    retry: '明確拒單後，允許切換一次同價同規格來源',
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
    retry: 'Try one equivalent supplier at the same price after confirmed rejection',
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
    retry: '拒否確定後に同額・同仕様の別の仕入先を一度試す',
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
    retry: '거절 확정 시 동일 가격과 사양의 다른 공급처로 한 번 재시도',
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
const limits: Record<string, string[]> = {
  'zh-CN': [
    '每日采购额度（元）',
    '今日入库',
    '待确认占用',
    '可用额度',
    '额度不足，请核对待确认订单或调整额度。',
    '按 UTC 结算，0 停止新采购。未决订单跨日占用额度，确认后计入入库日，明确拒绝后释放。',
  ],
  'zh-TW': [
    '每日採購額度（元）',
    '今日入庫',
    '待確認佔用',
    '可用額度',
    '額度不足，請核對待確認訂單或調整額度。',
    '按 UTC 結算，0 停止新採購。未決訂單跨日佔用額度，確認後計入入庫日，明確拒絕後釋放。',
  ],
  en: [
    'Daily purchase limit (CNY)',
    'Imported today',
    'On hold',
    'Available',
    'Insufficient budget. Check pending orders or change the limit.',
    'UTC day. Zero stops new purchases. Pending orders stay on hold across days until rejected or counted on the day of import.',
  ],
  ja: [
    '1日の仕入れ上限（元）',
    '本日の入庫',
    '保留中',
    '利用可能額',
    '上限不足です。未確定注文を確認するか上限を変更してください。',
    'UTC 基準です。0 で新規仕入れを停止します。未確定分は翌日以降も保留し、拒否で解除、入庫時にその日の分として計上します。',
  ],
  ko: [
    '일일 구매 한도 (위안)',
    '오늘 입고',
    '확인 대기',
    '사용 가능',
    '한도가 부족합니다. 대기 주문을 확인하거나 한도를 변경하세요.',
    'UTC 기준입니다. 0이면 신규 구매가 중지됩니다. 미확정 주문은 다음 날에도 한도를 차지하며 거절 시 해제되고 입고 시 해당 날짜에 반영됩니다.',
  ],
};
const result = z.object({ requestId: z.uuid(), state });
const overview = z.object({
  budget: z.object({
    version: z.number(),
    day: z.string(),
    cents: z.string(),
    spent: z.string(),
    held: z.string(),
    remaining: z.string(),
  }),
  routes: z.array(z.object({ sku: z.uuid(), choices: z.array(z.object({ source: z.string() })) })),
  sources: z.array(z.string()),
  local: z.array(z.object({ sku: z.uuid(), title: z.string(), cost: z.string() })),
  orders: z.array(
    result.extend({
      source: z.string(),
      remoteSku: z.string(),
      sku: z.uuid(),
      cents: z.string(),
      remoteRequest: z.uuid(),
    })
  ),
});
const products = z.array(
  z.object({
    sku: z.string(),
    title: z.string(),
    price: z.string(),
    available: z.number(),
    readOnly: z.boolean().optional(),
  })
);
const availability = z.object({
  sources: z.array(
    z.object({ source: z.string(), protocol: z.string(), wallet: z.string().nullable(), loaded: z.boolean() })
  ),
  rows: z.array(z.object({ sku: z.string(), local: z.number(), purchasable: z.number() })),
});
const stockLabels: Record<string, string[]> = {
  'zh-CN': [
    '核对上游库存与余额',
    '本站现货',
    '可采购',
    '只读',
    '按商品单独估算，受上游余额和本站日额度限制，不计入现货。',
  ],
  'zh-TW': [
    '核對上游庫存與餘額',
    '本站現貨',
    '可採購',
    '唯讀',
    '按商品單獨估算，受上游餘額及本站日額度限制，不計入現貨。',
  ],
  en: [
    'Check supplier stock and balances',
    'Local stock',
    'Purchasable',
    'Read only',
    'Per-product estimate capped by supplier funds and daily budget. Excluded from local stock.',
  ],
  ja: [
    '仕入先の在庫と残高を照会',
    '店舗在庫',
    '仕入可能',
    '閲覧のみ',
    '商品別の見込み数です。仕入先残高と日次予算を上限とし、店舗在庫には含めません。',
  ],
  ko: [
    '공급처 재고 및 잔액 확인',
    '보유 재고',
    '구매 가능',
    '읽기 전용',
    '상품별 예상 수량입니다. 공급처 잔액과 일일 한도가 적용되며 현지 재고에는 포함되지 않습니다.',
  ],
};
const money = (cents: string) => `¥${formatCny(BigInt(cents))}`;
type Cmd = { requestId: string; sku: string; remoteSku: string; source: string; cents: string };
export function Upstream({ session, t, lang }: Props & { lang: string }) {
  const [inspect, localLabel, possible, readonly, noteStock] = stockLabels[lang] ?? stockLabels.en;
  const inventory = useMutation({ mutationFn: () => api(availability, session, '/upstream/availability') });
  const w = labels[lang] ?? labels.en;
  const [daily, spent, heldLabel, available, limited, note] = limits[lang] ?? limits.en;
  const [retry, setRetry] = useState<string | null>(null);
  const [provider, setProvider] = useState('');
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['upstream'],
    queryFn: ({ signal }) => api(overview, session, '/upstream', { signal }),
    refetchInterval: import.meta.env.MODE === 'demo' ? false : 60000,
  });
  const update = useMutation({
    mutationFn: ({ form, version }: { form: FormData; version: number }) =>
      api(
        z.object({ ok: z.literal(true) }),
        session,
        '/upstream/budget',
        post({ cents: amount(form), version })
      ),
    onSettled: async () => {
      inventory.reset();
      await list.refetch();
    },
  });
  const source = provider || list.data?.sources[0] || '';
  const remote = useQuery({
    queryKey: ['upstream', 'products', source],
    enabled: !!source,
    queryFn: ({ signal }) => api(products, session, `/upstream/products/${source}`, { signal }),
  });
  const action = useMutation({
    mutationFn: (cmd: Cmd | (Pick<Cmd, 'requestId' | 'sku' | 'cents'> & { fallback?: true }) | string) =>
      typeof cmd === 'string'
        ? api(result, session, `/upstream/${cmd}/recover`, { method: 'POST' })
        : api(result, session, 'source' in cmd ? '/upstream' : '/upstream/route', post(cmd)),
    onSettled: async () => {
      inventory.reset();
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
      {error && <p role="alert">{issue(error) === 'RATE_LIMITED' ? limited : t[issue(error)]}</p>}
      {data && (
        <>
          <p>
            {data.budget.day} UTC · {daily} {money(data.budget.cents)}
          </p>
          <strong>
            {available} {money(data.budget.remaining)}
          </strong>
          <p>
            {spent} {money(data.budget.spent)} · {heldLabel} {money(data.budget.held)}
          </p>
          <small>{note}</small>
          <form
            className="inline"
            key={data.budget.version}
            onSubmit={async (e) => {
              e.preventDefault();
              const form = new FormData(e.currentTarget);
              if (
                await askDecision(
                  `${daily} · ${money(data.budget.cents)} → ¥${String(form.get('cents'))}\n${note}`
                )
              )
                update.mutate({ form, version: data.budget.version });
            }}
          >
            <Amount label={daily} value={formatCny(BigInt(data.budget.cents))} />
            <button type="submit" disabled={update.isPending || action.isPending || !!list.error}>
              {t.save}
            </button>
          </form>
          <Notice result={update} t={t} />
        </>
      )}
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
            <button
              type="button"
              className="plain"
              onClick={() => inventory.mutate()}
              disabled={inventory.isPending || action.isPending}
            >
              {inventory.isPending ? t.busy : inspect}
            </button>
            {inventory.error && <p role="alert">{t[issue(inventory.error)]}</p>}
            {inventory.data && (
              <>
                <small>{noteStock}</small>
                {inventory.data.sources.map((s) => (
                  <p key={s.source}>
                    {s.source} · {s.protocol} · {s.wallet === null ? '—' : money(s.wallet)} · {t.stock}{' '}
                    {s.loaded ? '✓' : '—'}
                  </p>
                ))}
              </>
            )}
            {data.routes.map(({ sku, choices }) => {
              const info = inventory.data?.rows.find((item) => item.sku === sku);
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
                  {choices.length > 1 && (
                    <label>
                      <input
                        type="checkbox"
                        checked={retry === sku}
                        onChange={(e) => setRetry(e.target.checked ? sku : null)}
                        disabled={action.isPending}
                      />
                      {w.retry}
                    </label>
                  )}
                  <p>{label}</p>
                  {info && (
                    <p>
                      {localLabel} {info.local} · {possible} {info.purchasable}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={
                      action.isPending ||
                      held ||
                      !!list.error ||
                      update.isPending ||
                      BigInt(data.budget.remaining) < BigInt(item.cost)
                    }
                    onClick={async () => {
                      const allow = retry === sku && choices.length > 1;
                      if (await askDecision([w.ask, label, ...(allow ? [w.retry] : [])].join('\n'))) {
                        setRetry(null);
                        action.mutate({
                          sku,
                          cents: item.cost,
                          requestId: crypto.randomUUID(),
                          fallback: allow ? true : undefined,
                        });
                      }
                    }}
                  >
                    {BigInt(data.budget.remaining) < BigInt(item.cost) ? limited : w.buy}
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
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const sku = String(new FormData(e.currentTarget).get('sku'));
                    if (
                      !p.readOnly &&
                      !action.isPending &&
                      !update.isPending &&
                      BigInt(data.budget.remaining) >= BigInt(p.price) &&
                      (await askDecision(
                        `${w.ask}\n${p.title} · ${money(p.price)} → ${targets.find((v) => v.sku === sku)?.title}`
                      ))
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
                      !!p.readOnly ||
                      !p.available ||
                      !targets.length ||
                      pending ||
                      update.isPending ||
                      BigInt(data.budget.remaining) < BigInt(p.price) ||
                      action.isPending ||
                      !!remote.error ||
                      !!list.error
                    }
                  >
                    {p.readOnly
                      ? readonly
                      : BigInt(data.budget.remaining) < BigInt(p.price)
                        ? limited
                        : w.buy}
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
