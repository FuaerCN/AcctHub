import { roundCurrency } from '@shared/domain/money';
import type { Env } from '../../env';
import { createDb } from '../../infra/db';
import type { ActiveAgentContext } from './agent.guard';
import { listAgentStoreMembersRepo, searchAgentOrdersRepo } from './agent.repo';

/** 分站独立订单检索（严格按 agent_id = ctx.agent.id 租户隔离） */
export async function searchAgentOrders(
  env: Env,
  ctx: ActiveAgentContext,
  query: { q: string; status: string; page: number; limit: number }
) {
  const db = createDb(env.DB);
  const { total, rows } = await searchAgentOrdersRepo(db, ctx.agent.id, query);

  return {
    total,
    page: query.page,
    limit: query.limit,
    items: rows.map((o) => ({
      id: o.id,
      order_no: o.orderNo,
      public_order_no: o.publicOrderNo,
      product_title: o.productTitle,
      spec_name: o.specName,
      quantity: o.quantity,
      total_amount: o.totalAmount,
      payment_fee_amount: Number(o.paymentFeeAmount || 0),
      commission_amount: o.commissionAmount,
      contact_email: o.contactEmail,
      payment_method: o.paymentMethod,
      settlement_mode: o.settlementMode,
      status: o.status,
      is_private_product: Number(o.productOwnerAgentId || 0) === ctx.agent.id,
      created_at: o.createdAt,
    })),
  };
}

/** 分站本店注册会员列表（只读，严格按 site_agent_id = ctx.agent.id 隔离） */
export async function listAgentStoreMembers(
  env: Env,
  ctx: ActiveAgentContext,
  query: { q: string; page: number; limit: number }
) {
  const db = createDb(env.DB);
  const { total, memberRows, orderStats } = await listAgentStoreMembersRepo(db, ctx.agent.id, query);

  const statMap = new Map(
    orderStats
      .filter((s) => s.userId !== null)
      .map((s) => [Number(s.userId), { count: Number(s.orderCount || 0), spent: Number(s.totalSpent || 0) }])
  );

  return {
    total,
    page: query.page,
    limit: query.limit,
    items: memberRows.map((m) => {
      const st = statMap.get(m.id);
      return {
        id: m.id,
        email: m.email,
        display_name: m.displayName,
        status: m.status || 'active',
        order_count: st?.count ?? 0,
        total_spent: roundCurrency(st?.spent ?? 0),
        created_at: m.createdAt,
      };
    }),
  };
}
