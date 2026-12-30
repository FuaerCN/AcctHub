import { expect, it } from 'vitest';
import { stripeActivity } from '../contracts/stripe-activity.ts';
import { readStatement } from './statements.ts';

const tenant = '018f5177-423e-74d3-985a-8dd57afb180c';
const merchant = 'acct_abcde';
const header =
  '\uFEFFreporting_category,created_utc,payment_intent_id,source_id,currency,gross,fee,net,description\r\n';
const charge = 'charge,2025-09-05 01:01:01,pi_123,ch_123,cny,10.99,0.03,10.96,"order, ""foo""\r\nnote"';
const refund = 'refund,2025-09-05T23:59:59Z,pi_123,re_456,CNY,-4.00,0,-4.00,return';
const csv = `${header}${charge}\r\n${refund}\r\n`;

it('Stripe 活动明细以分读取、按方向匹配原凭据，不保留描述和原始字段', async () => {
  const normalized = stripeActivity(csv, tenant, merchant);
  expect(normalized).toEqual({
    tenant,
    channel: 'stripe',
    day: '2025-09-05',
    complete: true,
    rows: [
      { merchant, kind: 'payment', receipt: 'pi_123', cents: '1099', fee: '3' },
      { merchant, kind: 'refund', receipt: 're_456', cents: '400', fee: '0' },
    ],
  });
  expect(await readStatement(new Response(csv).body, { tenant, merchant })).toEqual(normalized);
  expect(() => stripeActivity(csv + charge, tenant, merchant)).toThrow('DUPLICATE');
});

it('拒绝空单、残缺 CSV、跨日、错币、错误方向、净额不平和未支持业务', () => {
  for (const invalid of [
    header,
    header + charge.slice(0, -1),
    csv.replace('CNY', 'USD'),
    csv.replace('05T', '06T'),
    csv.replace('10.99', '10.991'),
    csv.replace('10.96', '10.95'),
    csv.replace('re_456', 'ch_456'),
    csv.replace('refund', 'dispute'),
    csv.replace('-4.00', '4.00'),
    csv.replace('gross', 'net'),
    csv.replace('created_utc', 'created'),
    csv.replace('23:59:59', '24:59:59'),
  ]) {
    expect(() => stripeActivity(invalid, tenant, merchant)).toThrow();
  }
});
