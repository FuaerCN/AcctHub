import type { Offer } from '../../packages/contracts/store';
import { parseCny } from '../../packages/money';

const normalize = (s: string) => s.normalize('NFKC').trim().toLowerCase();
// 在浏览器内检索。只有明确的人民币预算表达式才作为上限，型号中的数字按原文匹配。
export function findOffer(query: string) {
  const text = normalize(query);
  const match =
    /(?:^|\s)(?:预算|預算|预算不超过|不超过|不超過|budget|up to|予算|예산|<=|≤)\s*[:：]?\s*(?:¥|cny)?\s*(\d+(?:\.\d{1,2})?)\s*(?:元|cny)?(?=\s|$)/u.exec(
      text
    );
  let cap: bigint | undefined;
  if (match) {
    try {
      cap = parseCny(match[1]);
    } catch {
      return () => false;
    }
  }
  const words = (match ? text.replace(match[0], ' ') : text).split(/\s+/).filter(Boolean);
  return (item: Offer) => {
    if (cap !== undefined && BigInt(item.price) > cap) return false;
    if (!words.length) return true;
    const fields = [item.title, item.category, item.description, item.family, item.variant].map((v) =>
      normalize(v ?? '')
    );
    return words.every((word) => fields.some((field) => field.includes(word)));
  };
}
