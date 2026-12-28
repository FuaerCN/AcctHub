import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { z } from 'zod';
import { type FormAnswers, formDefinition } from '../../packages/contracts/forms.ts';
import { catalog } from '../../packages/contracts/store.ts';
import { formatCny } from '../../packages/money';
import type { Person } from './auth';
import { askDecision } from './decision';
import { type FormHandle, InlineForm } from './Forms';
import { Amount, amount, Notice, type Props, post } from './fields';
import { api, issue } from './shop';

const labels: Record<
  string,
  {
    title: string;
    new: string;
    hint: string;
    name: string;
    buy: string;
    confirm: string;
    received: string;
    check: string;
    original: string;
  }
> = {
  'zh-CN': {
    title: '组合套餐',
    new: '创建套餐',
    hint: '选择 2 至 8 种在售商品，每种一件。总价要覆盖各项成本且低于单买总价。',
    name: '套餐名称',
    buy: '购买并领取',
    confirm: '立即从钱包扣款并领取全部商品。不可自助退款，可按子订单申请售后。',
    received: '已领取，前往我的订单查看',
    check: '核对交易结果',
    original: '单买合计',
  },
  'zh-TW': {
    title: '組合套餐',
    new: '建立套餐',
    hint: '選擇 2 至 8 種在售商品，每種一件。總價需涵蓋成本且低於單買總價。',
    name: '套餐名稱',
    buy: '購買並領取',
    confirm: '立即從錢包扣款並領取全部商品。無法自助退款，可依子訂單申請售後。',
    received: '已領取，前往我的訂單查看',
    check: '核對交易結果',
    original: '單買合計',
  },
  en: {
    title: 'Bundles',
    new: 'Create bundle',
    hint: 'Choose 2–8 products, one of each. Cover costs and price below the individual total.',
    name: 'Bundle name',
    buy: 'Buy and claim',
    confirm:
      'Pay now from your wallet and claim all items. No self-service refunds. Contact support for individual items.',
    received: 'Claimed. See My orders.',
    check: 'Check purchase',
    original: 'Individual total',
  },
  ja: {
    title: 'セット商品',
    new: 'セットを作成',
    hint: '2〜8商品を各1点選択。原価以上、単品合計未満で設定してください。',
    name: 'セット名',
    buy: '購入して受け取る',
    confirm: '残高で決済し全商品を受け取ります。自己返金不可。商品ごとにサポートを利用できます。',
    received: '受取済み。注文履歴をご確認ください。',
    check: '購入状況を確認',
    original: '単品合計',
  },
  ko: {
    title: '묶음 상품',
    new: '묶음 생성',
    hint: '2~8개 상품을 하나씩 선택하세요. 총원가 이상, 단품 합계 미만으로 설정하세요.',
    name: '묶음 이름',
    buy: '구매 후 수령',
    confirm: '지갑에서 즉시 결제하고 모두 수령합니다. 직접 환불은 불가하며 개별 주문별로 문의하세요.',
    received: '수령 완료. 내 주문을 확인하세요.',
    check: '거래 확인',
    original: '단품 합계',
  },
};

type Page = Props & { lang: string };
const item = z.object({
  sku: z.uuid(),
  title: z.string(),
  parts: z.array(z.object({ sku: z.uuid(), title: z.string(), form: formDefinition.nullable() })),
  price: z.string(),
  available: z.boolean(),
});
const request = z.object({
  sku: z.uuid(),
  expectedCents: z.string().regex(/^[1-9]\d{0,11}$/),
  requestId: z.uuid(),
});
const receipt = z.object({
  id: z.uuid(),
  orders: z.array(z.object({ id: z.uuid(), title: z.string(), price: z.string() })),
});
function CreateBundle({ session, t, lang }: Page) {
  const w = labels[lang];
  const client = useQueryClient();
  const [selected, setSelected] = useState<string[]>([]);
  const store = useQuery({
    queryKey: ['store'],
    queryFn: ({ signal }) => api(catalog, session, '/store', { signal }),
  });
  const offers = store.data?.offers ?? [];
  const sum = offers.reduce((n, o) => n + (selected.includes(o.sku) ? BigInt(o.price) : 0n), 0n);
  const add = useMutation({
    mutationFn: (form: FormData) =>
      api(
        z.object({ sku: z.uuid() }),
        session,
        '/bundles',
        post({ title: form.get('title'), price: amount(form, 'price'), skus: selected })
      ),
    onSuccess: () => client.invalidateQueries({ queryKey: ['bundles'] }),
  });
  return (
    <article>
      <h3>{w.new}</h3>
      <small>{w.hint}</small>
      <form
        id="bundle-form"
        onSubmit={(e) => {
          e.preventDefault();
          const form = e.currentTarget;
          add.mutate(new FormData(form), {
            onSuccess: () => {
              form.reset();
              setSelected([]);
            },
          });
        }}
      >
        <label>
          {w.name}
          <input name="title" required maxLength={160} />
        </label>
        <fieldset disabled={add.isPending} style={{ maxHeight: 220, overflowY: 'auto' }}>
          {offers.map((row) => (
            <label key={row.sku} style={{ display: 'block' }}>
              <input
                type="checkbox"
                name="sku"
                checked={selected.includes(row.sku)}
                value={row.sku}
                disabled={!selected.includes(row.sku) && (row.available === 0 || selected.length >= 8)}
                style={{ width: 'auto', marginRight: 10 }}
                onChange={(e) =>
                  setSelected(
                    e.target.checked ? [...selected, row.sku] : selected.filter((s) => s !== row.sku)
                  )
                }
              />
              {row.title} · ¥{formatCny(BigInt(row.price))}
            </label>
          ))}
        </fieldset>
        <p>
          {w.original} · ¥{formatCny(sum)}
        </p>
        <Amount label={t.price} name="price" />
        <Notice t={t} result={add} />
        <button type="submit" disabled={add.isPending || selected.length < 2}>
          {w.new}
        </button>
      </form>
    </article>
  );
}

export function Bundles({ session, t, admin, lang }: Page & { admin: boolean }) {
  const w = labels[lang];
  const client = useQueryClient();
  const person = client.getQueryData<Person>(['me']);
  const key = `accthub.bundle:${person?.slug}:${person?.email}`;
  const [pending, setPending] = useState(() => {
    try {
      return request.safeParse(JSON.parse(sessionStorage.getItem(key) ?? 'null')).data;
    } catch {
      return undefined;
    }
  });
  const list = useQuery({
    queryKey: ['bundles'],
    queryFn: ({ signal }) => api(z.object({ items: z.array(item) }), session, '/bundles', { signal }),
  });
  const handles = useRef(new Map<string, FormHandle>());
  const answers = useRef<Record<string, FormAnswers> | undefined>(undefined);
  const [sequence, setSequence] = useState(0);
  const buy = useMutation({
    mutationFn: async ({ input, check }: { input: z.infer<typeof request>; check: boolean }) => {
      const { sku, requestId, expectedCents } = input;
      return check
        ? api(receipt, session, `/bundles/receipts/${requestId}`)
        : api(
            receipt,
            session,
            `/bundles/${sku}/buy`,
            post({ requestId, expectedCents, forms: answers.current })
          );
    },
    onSettled: (_, error, { check }) => {
      if (!error || (!check && issue(error) !== 'INTERNAL' && issue(error) !== 'UNAUTHORIZED')) {
        answers.current = undefined;
        if (!error) setSequence((n) => n + 1);
        sessionStorage.removeItem(key);
        setPending(undefined);
      }
      return Promise.all(
        ['orders', 'store', 'bundles', 'groups'].map((name) => client.invalidateQueries({ queryKey: [name] }))
      );
    },
  });
  async function submit(row: z.infer<typeof item>) {
    const forms: Record<string, FormAnswers> = {};
    for (const part of row.parts) {
      if (!part.form) continue;
      const form = handles.current.get(row.sku + part.sku)?.capture();
      if (!form) return;
      forms[part.sku] = form;
    }
    if (
      !(await askDecision(
        `${row.title} · ¥${formatCny(BigInt(row.price))}\n${row.parts.map((part) => part.title).join(' + ')}\n${w.confirm}`
      ))
    )
      return;
    const input = { sku: row.sku, expectedCents: row.price, requestId: crypto.randomUUID() };
    sessionStorage.setItem(key, JSON.stringify(input));
    answers.current = Object.keys(forms).length ? forms : undefined;
    setPending(input);
    buy.mutate({ input, check: false });
  }
  if (!admin && !pending && !buy.data && !buy.error && !list.error && !list.data?.items.length) return null;
  return (
    <section>
      <h2>{w.title}</h2>
      {admin ? <CreateBundle session={session} lang={lang} t={t} /> : <p>{w.confirm}</p>}
      {list.error && <p role="alert">{t[issue(list.error)]}</p>}
      {buy.error && <p role="alert">{t[issue(buy.error)]}</p>}
      {pending && !buy.isPending && (
        <article>
          <p>
            {t.unknown} · ¥{formatCny(BigInt(pending.expectedCents))}
          </p>
          <code>{pending.requestId}</code>
          <div className="buttons">
            <button
              type="button"
              className="plain"
              onClick={() => buy.mutate({ input: pending, check: true })}
            >
              {w.check}
            </button>
            <button type="button" onClick={() => buy.mutate({ input: pending, check: false })}>
              {t.retry}
            </button>
          </div>
        </article>
      )}
      {buy.data && (
        <article role="status">
          {w.received}
          {buy.data.orders.map((o) => (
            <div key={o.id}>
              {o.title} · ¥{formatCny(BigInt(o.price))}
              <code>{o.id}</code>
            </div>
          ))}
        </article>
      )}
      {list.data?.items.map((row) => (
        <article className="between order" key={row.sku}>
          <div>
            <b>
              {row.title} · ¥{formatCny(BigInt(row.price))}
            </b>
            <small>{row.parts.map((part) => part.title).join(' + ')}</small>
            {!admin &&
              row.available &&
              row.parts.map(
                (part) =>
                  part.form && (
                    <fieldset key={part.sku} disabled={Boolean(pending) || buy.isPending}>
                      <legend>{part.title}</legend>
                      <InlineForm
                        key={sequence}
                        ref={(handle) => {
                          const id = row.sku + part.sku;
                          if (handle) handles.current.set(id, handle);
                          else handles.current.delete(id);
                        }}
                        t={t}
                        lang={lang}
                        config={part.form}
                      />
                    </fieldset>
                  )
              )}
          </div>
          {!admin && (
            <button
              type="button"
              disabled={!row.available || Boolean(pending) || buy.isPending}
              onClick={() => submit(row)}
            >
              {row.available ? w.buy : t.SOLD_OUT}
            </button>
          )}
        </article>
      ))}
    </section>
  );
}
