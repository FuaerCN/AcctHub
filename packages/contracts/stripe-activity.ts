import { z } from 'zod';
import { parseCny } from '../money/index.ts';

// 按记录解析带 BOM、转义双引号、字段内逗号和换行的 CSV。单行列数受限，原始列不进入账本。
function* records(csv: string) {
  const text = csv.replace(/^\uFEFF/, '');
  const field = /"((?:[^"]|"")*)"|([^",\r\n]*)/y;
  let cursor = 0;
  while (cursor < text.length) {
    const row: string[] = [];
    for (;;) {
      field.lastIndex = cursor;
      const value = field.exec(text);
      if (!value || row.length >= 256) throw new Error('INVALID');
      row.push((value[1]?.replaceAll('""', '"') ?? value[2]).trim());
      cursor = field.lastIndex;
      if (text[cursor] === ',') {
        cursor++;
        continue;
      }
      if (text[cursor] === '\r') cursor++;
      if (text[cursor] === '\n') cursor++;
      else if (cursor < text.length) throw new Error('INVALID');
      break;
    }
    if (row.length !== 1 || row[0]) yield row;
  }
}

export const stripeMerchant = z.string().regex(/^acct_[A-Za-z0-9]{1,75}$/);
export function stripeActivity(csv: string, tenant: string, merchant: string) {
  stripeMerchant.parse(merchant);
  const source = records(csv);
  const header = source.next().value;
  if (!header || header.includes('') || new Set(header).size !== header.length) throw new Error('INVALID');
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error('INVALID');
    return index;
  };
  const at = column('created_utc'),
    category = column('reporting_category'),
    currency = column('currency'),
    pi = column('payment_intent_id'),
    origin = column('source_id'),
    gross = column('gross'),
    fee = column('fee'),
    net = column('net');
  const rows: {
    merchant: string;
    kind: 'payment' | 'refund';
    receipt: string;
    cents: string;
    fee: string;
  }[] = [];
  const seen = new Set<string>();
  let day = '';
  for (const row of source) {
    if (rows.length >= 10000 || row.length !== header.length || row[currency].toUpperCase() !== 'CNY')
      throw new Error('INVALID');
    const time = /^(\d{4}-\d{2}-\d{2})[ T](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z?$/.exec(row[at]);
    if (!time || (day && day !== time[1])) throw new Error('INVALID');
    day = time[1];
    const charge = row[category] === 'charge';
    if (!charge && row[category] !== 'refund') throw new Error('INVALID');
    const receipt = charge ? row[pi] : row[origin];
    if (!(charge ? /^pi_[A-Za-z0-9_-]+$/ : /^re_[A-Za-z0-9_-]+$/).test(receipt)) throw new Error('INVALID');
    if (seen.has(receipt)) throw new Error('DUPLICATE');
    seen.add(receipt);
    const value = parseCny(row[gross]),
      cost = parseCny(row[fee]);
    if ((charge ? value <= 0n : value >= 0n) || cost < 0n || value - cost !== parseCny(row[net]))
      throw new Error('INVALID');
    rows.push({
      merchant,
      kind: charge ? 'payment' : 'refund',
      receipt,
      cents: String(charge ? value : -value),
      fee: String(cost),
    });
  }
  if (!rows.length || !z.iso.date().safeParse(day).success) throw new Error('INVALID');
  return { tenant, channel: 'stripe' as const, day, complete: true as const, rows };
}
