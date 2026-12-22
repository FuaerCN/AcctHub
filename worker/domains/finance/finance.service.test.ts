import { afterEach, describe, expect, it } from 'vitest';
import { createTestD1Database } from '../../../tests/integration/helpers/test-d1';
import { orders } from '../../db/schema/index';
import type { Env } from '../../env';
import { createDb } from '../../infra/db';
import { buildFinanceReconciliationCsv, escapeCsvCell } from './finance.service';

describe('finance.service CSV 导出与公式注入防护', () => {
  let closeFn: (() => void) | undefined;

  afterEach(() => {
    closeFn?.();
    closeFn = undefined;
  });

  it('escapeCsvCell 拦截 = + - @ 等公式前缀并安全转义双引号', () => {
    expect(escapeCsvCell('=CMD|calc')).toBe(`"'=CMD|calc"`);
    expect(escapeCsvCell('+1+1')).toBe(`"'+1+1"`);
    expect(escapeCsvCell('-2+3')).toBe(`"'-2+3"`);
    expect(escapeCsvCell('@SUM(A1)')).toBe(`"'@SUM(A1)"`);
    expect(escapeCsvCell('\tcell')).toBe(`"'\tcell"`);
    expect(escapeCsvCell('普通"文本"')).toBe(`"普通""文本"""`);
    expect(escapeCsvCell(null)).toBe(`""`);
  });

  it('buildFinanceReconciliationCsv 仅导出主站商品订单并包含 UTF-8 BOM', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    closeFn = close;
    const db = createDb(d1);
    const env = { DB: d1 } as unknown as Env;

    await db.insert(orders).values([
      {
        orderNo: 'ORD-MAIN-CSV',
        contactEmail: 'a@test.local',
        productId: 1,
        productOwnerAgentId: 0,
        productTitle: '=EVIL',
        unitPrice: 50,
        totalAmount: 50,
        status: 'delivered',
      },
      {
        orderNo: 'ORD-PRIV-CSV',
        contactEmail: 'b@test.local',
        productId: 2,
        productOwnerAgentId: 9,
        productTitle: '分站私有商品不应导出',
        unitPrice: 80,
        totalAmount: 80,
        status: 'delivered',
      },
    ]);

    const { filename, csvBody } = await buildFinanceReconciliationCsv(env, '30');
    expect(filename).toBe('accthub-reconciliation-30d.csv');
    const bytes = new Uint8Array(await new Response(csvBody).arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8').decode(bytes);
    expect(text).toContain('ORD-MAIN-CSV');
    expect(text).toContain(`"'=EVIL"`);
    expect(text).not.toContain('ORD-PRIV-CSV');
  });
});
