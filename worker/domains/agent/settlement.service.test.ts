import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestD1Database } from '../../../tests/integration/helpers/test-d1';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  orders,
  products,
  refundCommissionRecoveries,
  users,
} from '../../db/schema/index';
import type { Env } from '../../env';
import { createDb } from '../../infra/db';
import { loadAgentLineageChainRepo } from './settlement.repo';
import { settleRecursiveOrderProfits } from './settlement.service';
import { postAgentCommissions } from './settlement-posting.repo';
import { planAgentUpgrade } from './upgrade-plan.service';
import { postAgentUpgradePayment } from './upgrade-posting.repo';
import { createWithdrawalWithWalletPosting } from './withdrawal-posting.repo';

function createTestD1Env() {
  const { d1, close } = createTestD1Database({ applyMigrations: true });
  const db = createDb(d1);
  const env = { DB: d1 } as unknown as Env;
  return { db, env, close };
}

describe('settlement.service 与 loadAgentLineageChainRepo 单元测试', () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
  });

  it('loadAgentLineageChainRepo 能防御环路指针并按 maxDepth = 16 截断', async () => {
    const t = createTestD1Env();
    cleanup = t.close;

    const [tier] = await t.db
      .insert(agentTiers)
      .values({ code: 't1', name: 'T1', discountRate: 0.8 })
      .returning();

    // 构造 20 级链，缺少 ancestor_path 以触发 parentAgentId 回溯 + 环路测试
    const agentIds: number[] = [];
    for (let i = 0; i < 20; i++) {
      const [u] = await t.db
        .insert(users)
        .values({ email: `u${i}@test.local`, displayName: `U${i}`, passwordHash: 'x', role: 'agent' })
        .returning();
      const [a] = await t.db
        .insert(agents)
        .values({
          userId: u.id,
          tierId: tier.id,
          parentAgentId: i > 0 ? agentIds[i - 1] : null,
          ancestorPath: '/',
          slug: `a-${i}`,
          brandName: `A${i}`,
          apiKey: `key-${i}`,
          status: 'active',
        })
        .returning();
      agentIds.push(a.id);
    }

    // 截断深度验证：1 个卖方 + 最多 16 个祖先
    const deepChain = await loadAgentLineageChainRepo(t.db, agentIds[19], 16);
    expect(deepChain).not.toBeNull();
    expect(deepChain?.seller.id).toBe(agentIds[19]);
    expect(deepChain?.ancestors).toHaveLength(16);

    // 环路验证：A -> B -> A 不会死循环
    const [ua] = await t.db
      .insert(users)
      .values({ email: 'loopa@test.local', displayName: 'LA', passwordHash: 'x', role: 'agent' })
      .returning();
    const [ub] = await t.db
      .insert(users)
      .values({ email: 'loopb@test.local', displayName: 'LB', passwordHash: 'x', role: 'agent' })
      .returning();
    const [aa] = await t.db
      .insert(agents)
      .values({
        userId: ua.id,
        tierId: tier.id,
        ancestorPath: '/',
        slug: 'loop-a',
        brandName: 'LoopA',
        apiKey: 'k-la',
        status: 'active',
      })
      .returning();
    const [ab] = await t.db
      .insert(agents)
      .values({
        userId: ub.id,
        tierId: tier.id,
        parentAgentId: aa.id,
        ancestorPath: '/',
        slug: 'loop-b',
        brandName: 'LoopB',
        apiKey: 'k-lb',
        status: 'active',
      })
      .returning();
    await t.db.update(agents).set({ parentAgentId: ab.id }).where(eq(agents.id, aa.id));

    const loopChain = await loadAgentLineageChainRepo(t.db, ab.id, 16);
    expect(loopChain?.ancestors.map((a) => a.id)).toEqual([aa.id]);
  });

  it('B2B 批采传入 unitMainPrice 时多级极差按逐级单价乘数量精确守恒，零 1 分钱误差', async () => {
    const t = createTestD1Env();
    cleanup = t.close;

    const [grp] = await t.db.insert(categoryGroups).values({ slug: 'g', name: 'G' }).returning();
    const [cat] = await t.db.insert(categories).values({ groupId: grp.id, slug: 'c', name: 'C' }).returning();
    const [prod] = await t.db
      .insert(products)
      .values({ categoryId: cat.id, slug: 'p', title: 'P', basePrice: 10.05 })
      .returning();

    const [t1] = await t.db
      .insert(agentTiers)
      .values({ code: 'l1', name: 'L1', discountRate: 0.7 })
      .returning();
    const [t2] = await t.db
      .insert(agentTiers)
      .values({ code: 'l2', name: 'L2', discountRate: 0.8 })
      .returning();
    const [t3] = await t.db
      .insert(agentTiers)
      .values({ code: 'l3', name: 'L3', discountRate: 0.85 })
      .returning();

    const [u1] = await t.db
      .insert(users)
      .values({ email: 'l1@t.local', displayName: 'L1', passwordHash: 'x', role: 'agent' })
      .returning();
    const [u2] = await t.db
      .insert(users)
      .values({ email: 'l2@t.local', displayName: 'L2', passwordHash: 'x', role: 'agent' })
      .returning();
    const [u3] = await t.db
      .insert(users)
      .values({ email: 'l3@t.local', displayName: 'L3', passwordHash: 'x', role: 'agent' })
      .returning();

    const [a1] = await t.db
      .insert(agents)
      .values({
        userId: u1.id,
        tierId: t1.id,
        ancestorPath: '/',
        slug: 's1',
        brandName: 'S1',
        apiKey: 'k1',
        status: 'active',
      })
      .returning();
    const [a2] = await t.db
      .insert(agents)
      .values({
        userId: u2.id,
        tierId: t2.id,
        parentAgentId: a1.id,
        ancestorPath: `/${a1.id}/`,
        slug: 's2',
        brandName: 'S2',
        apiKey: 'k2',
        status: 'active',
      })
      .returning();
    const [a3] = await t.db
      .insert(agents)
      .values({
        userId: u3.id,
        tierId: t3.id,
        parentAgentId: a2.id,
        ancestorPath: `/${a1.id}/${a2.id}/`,
        slug: 's3',
        brandName: 'S3',
        apiKey: 'k3',
        status: 'active',
      })
      .returning();

    // 10.05 * 0.85 = 8.54, * 3 = 25.62; L2 = 8.04 * 3 = 24.12 (极差 1.50); L1 = 7.04 * 3 = 21.12 (极差 3.00)
    await t.db.insert(orders).values({
      orderNo: 'B2B-PREC-001',
      agentId: a3.id,
      contactEmail: 'l3@t.local',
      productId: prod.id,
      productTitle: 'P',
      quantity: 3,
      unitPrice: 8.54,
      totalAmount: 25.62,
      status: 'processing',
    });

    const res = await settleRecursiveOrderProfits({
      env: t.env,
      orderNo: 'B2B-PREC-001',
      sellingAgentId: a3.id,
      baseMainTotal: 30.15,
      totalAmount: 25.62,
      mode: 'b2b_api',
      unitMainPrice: 10.05,
      quantity: 3,
    });

    expect(res.totalSettledToChain).toBe(4.5);
    const ledgers = await t.db.select().from(commissionLedger);
    expect(ledgers.map((l) => [l.beneficiaryAgentId, l.amount])).toEqual([
      [a2.id, 1.5],
      [a1.id, 3],
    ]);
  });

  it('UNIT-OFFSET-SHORTCIRCUIT 欠款核销在非欠款条件失败时最多重查 2 次即短路退出，不空转 12 轮', async () => {
    const raw = createTestD1Database({ applyMigrations: true });
    cleanup = raw.close;

    let receivableQueryCount = 0;
    let walletEventBatchCount = 0;
    const trackedD1 = new Proxy(raw.d1, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (query: string) => {
            if (/^\s*select\b[\s\S]*\bfrom\s+"refund_commission_recoveries"/i.test(query)) {
              receivableQueryCount++;
            }
            if (/^\s*insert\s+into\s+"wallet_events"\s*\(/i.test(query)) {
              walletEventBatchCount++;
            }
            return target.prepare(query);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    const db = createDb(trackedD1);
    const env: Env = {
      DB: trackedD1,
      APP_ENV: 'test',
      SANDBOX_MODE: 'false',
    };

    const [tier] = await db
      .insert(agentTiers)
      .values({ code: 'sc_t1', name: 'SC-T1', discountRate: 0.75, minRecharge: 200 })
      .returning();
    const [childTier] = await db
      .insert(agentTiers)
      .values({ code: 'sc_t2', name: 'SC-T2', discountRate: 0.85, minRecharge: 200 })
      .returning();
    const [parentUser] = await db
      .insert(users)
      .values({
        email: 'sc-parent@test.local',
        displayName: 'SCP',
        passwordHash: 'x',
        role: 'agent',
        balance: 50,
      })
      .returning();
    const [childUser] = await db
      .insert(users)
      .values({
        email: 'sc-child@test.local',
        displayName: 'SCC',
        passwordHash: 'x',
        role: 'user',
        balance: 10,
      })
      .returning();
    const [parentAgent] = await db
      .insert(agents)
      .values({
        userId: parentUser.id,
        tierId: tier.id,
        ancestorPath: '/',
        slug: 'sc-parent',
        brandName: 'SCP',
        apiKey: 'sc-k1',
        status: 'active',
      })
      .returning();
    await db.update(agentTiers).set({ ownerAgentId: parentAgent.id }).where(eq(agentTiers.id, childTier.id));

    const [grp] = await db.insert(categoryGroups).values({ slug: 'sc-g', name: 'G' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'sc-c', name: 'C' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({ categoryId: cat.id, slug: 'sc-p', title: 'P', basePrice: 20 })
      .returning();

    await db.insert(orders).values({
      orderNo: 'SC-ORD-1',
      agentId: parentAgent.id,
      contactEmail: 'sc-parent@test.local',
      productId: prod.id,
      productTitle: 'P',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      status: 'processing',
    });

    await db.insert(refundCommissionRecoveries).values({
      orderNo: 'SC-REC-OLD',
      beneficiaryAgentId: parentAgent.id,
      userId: parentUser.id,
      assessedAmount: 10,
      recoveredAmount: 0,
      receivableAmount: 10,
    });

    // 场景 1：postAgentCommissions 传入失效 guard，虽有历史欠款但快照未变，最多查 2 次并仅尝试 1 次批处理
    receivableQueryCount = 0;
    walletEventBatchCount = 0;
    const commRes = await postAgentCommissions(db, {
      orderNo: 'SC-ORD-1',
      amount: 5,
      guard: sql`0`,
      postings: [
        {
          orderNo: 'SC-ORD-1',
          userId: parentUser.id,
          beneficiaryAgentId: parentAgent.id,
          sourceAgentId: parentAgent.id,
          hopDistance: 0,
          rewardType: 'direct_sale',
          amount: 5,
          revenue: 20,
          walletNote: '短路测试',
          note: '短路测试',
        },
      ],
    });
    expect(commRes).toEqual({ applied: false, amount: null });
    expect(receivableQueryCount).toBeLessThanOrEqual(2);
    expect(walletEventBatchCount).toBe(1);

    // 场景 2：postAgentUpgradePayment 余额不足（fromBalance = true，余额 10 < 200）且上级有欠款，最多查 2 次即短路
    const upgradePlan = await planAgentUpgrade(env, {
      userId: childUser.id,
      amount: 200,
      ownerId: parentAgent.id,
      tierId: childTier.id,
      desiredSlug: 'sc-child-shop',
    });
    receivableQueryCount = 0;
    walletEventBatchCount = 0;
    const upgradeRes = await postAgentUpgradePayment(db, {
      refNo: 'SC-UPG-1',
      amount: 200,
      tierName: childTier.name,
      paymentMethod: 'balance',
      plan: upgradePlan,
      fromBalance: true,
      expectedTotal: 0,
    });
    expect(upgradeRes).toEqual({ applied: false, amount: null });
    expect(receivableQueryCount).toBeLessThanOrEqual(2);
    expect(walletEventBatchCount).toBe(1);

    // 场景 3：createWithdrawalWithWalletPosting 遇到代理非 active 状态且有历史欠款，最多查 2 次即短路
    await db.update(agents).set({ status: 'suspended' }).where(eq(agents.id, parentAgent.id));
    receivableQueryCount = 0;
    walletEventBatchCount = 0;
    const wdRes = await createWithdrawalWithWalletPosting(db, {
      agentId: parentAgent.id,
      userId: parentUser.id,
      amount: 20,
      feeRate: 0,
      feeAmount: 0,
      netAmount: 20,
      channel: 'alipay',
      accountInfo: '13800138000',
      accountName: '测试',
    });
    expect(wdRes.ok).toBe(false);
    expect(receivableQueryCount).toBeLessThanOrEqual(2);
    expect(walletEventBatchCount).toBe(1);
  });
});
