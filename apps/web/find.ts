import type { Offer } from '../../packages/contracts/store';
import { parseCny } from '../../packages/money';

const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();
export function paths(category = '') {
  const parts = category
    .split('/')
    .map((v) => v.trim())
    .filter(Boolean);
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}
// 对话只叠加可核实的条件。原始标题、已审译文、标签与规格都可命中。
export function criteria(query: string) {
  let text = normalize(query).replace(/[,，。！？!?]/gu, ' ');
  text = text.replace(
    /^(?:请帮我找|請幫我找|帮我找|幫我找|我想要|我想买|我想買|请推荐|請推薦|show me\b|find me\b|i want\b|찾아줘|探して)\s*/u,
    ''
  );
  const inStock =
    /(?:^|\s)(?:只看有货|只看有貨|仅有货|僅有貨|有货|有貨|in stock|在庫あり|재고 있음)(?=\s|$)/gu;
  const needsStock = inStock.test(text);
  text = text.replace(inStock, ' ');
  const minimum = /(?:^|\s)(?:库存至少|庫存至少|stock >=|在庫>=|재고>=)\s*(\d+)(?=\s|$)/u.exec(text);
  if (minimum) text = text.replace(minimum[0], ' ');
  const quantity = minimum ? Math.max(needsStock ? 1 : 0, Number(minimum[1])) : needsStock ? 1 : 0;
  const money =
    /(?:^|\s)(?:预算|預算|预算不超过|預算不超過|不超过|不超過|budget|up to|予算|예산|<=|≤)\s*[:：]?\s*(?:¥|cny)?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|cny)?(?=\s|$)/u.exec(
      text
    );
  let cap: bigint | undefined;
  if (money) {
    try {
      cap = parseCny(money[1]);
    } catch {
      return null;
    }
    text = text.replace(money[0], ' ');
  }
  const words = text.split(/\s+/u).filter(Boolean);
  if (!Number.isSafeInteger(quantity) || quantity > 2147483647) return null;
  return { cap, quantity, words };
}
// 只有明确的人民币预算表达式才作为上限，型号中的数字按原文匹配。
export function findOffer(query: string) {
  const input = criteria(query);
  return (item: Offer) => {
    if (
      !input ||
      item.available < input.quantity ||
      (input.cap !== undefined && BigInt(item.price) > input.cap)
    )
      return false;
    const copies = Object.values(item.translations ?? {}).flatMap((v) =>
      v ? [v.title, v.category, v.description] : []
    );
    const fields = [
      item.title,
      item.category,
      item.description,
      item.family,
      item.variant,
      ...(item.tags ?? []),
      ...copies,
    ].map((v) => normalize(v ?? ''));
    return input.words.every((word) => fields.some((field) => field.includes(word)));
  };
}
