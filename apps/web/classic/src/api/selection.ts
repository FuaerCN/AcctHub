import { z } from 'zod';
import { order } from '../../../../../packages/contracts/store';
import { api } from '../../../shop';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { key, skuFor, yuan } from './platform';

const rule = z.object({
  id: z.uuid(),
  sku: z.uuid(),
  title: z.string(),
  mode: z.string(),
  price: z.string(),
  available: z.int(),
  choices: z.array(z.string()).nullable(),
  premiums: z.record(z.string(), z.object({ label: z.string(), extra: z.string() })).nullable(),
});
const choices = new Map<number, { sku: string; rule: string; selection: string }>();
subscribeAuthChanges(() => choices.clear());
export async function pickRules(token: string) {
  const { items } = await api(z.object({ items: z.array(rule) }), token, '/pricing');
  return items.filter((i) => i.mode === 'pick');
}
export async function listChoices(token: string, product: string, spec?: string) {
  if (spec && spec !== 'default') throw new Error('INVALID');
  const revision = getAuthRevision();
  const sku = z.uuid().safeParse(product).success ? product : skuFor(Number(product));
  const entry = (await pickRules(token)).find((i) => i.sku === sku);
  if (revision !== getAuthRevision()) throw new Error('STALE');
  const cards = (entry?.choices ?? []).map((selection, index) => {
    if (!entry) throw new Error('STALE');
    const id = key(`pick:${entry.id}:${selection}`);
    choices.set(id, { rule: entry.id, sku, selection });
    const option = entry.premiums?.[selection];
    return { id, public_label: option?.label ?? `#${index + 1}`, select_fee: yuan(option?.extra ?? '0') };
  });
  return { allow_card_selection: !!entry, default_select_fee: 0, cards };
}
export async function buyChoice(
  token: string,
  sku: string,
  id: number,
  expectedCents: string,
  requestId: string
) {
  const item = choices.get(id);
  if (!item || item.sku !== sku) throw new Error('STALE');
  const { orders } = await api(
    z.object({ orders: z.array(z.uuid()).length(1) }),
    token,
    '/pricing/checkout',
    {
      method: 'POST',
      body: JSON.stringify({
        rule: item.rule,
        selection: item.selection,
        expectedCents,
        quantity: 1,
        requestId,
      }),
    }
  );
  return api(order, token, `/orders/${orders[0]}`);
}
