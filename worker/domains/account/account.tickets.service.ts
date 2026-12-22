import {
  type BatchTotpVaultInput,
  type CreateTicketInput,
  type CreateTotpVaultInput,
  type ReplyTicketInput,
  resolveOrderWarrantySnapshot,
} from '@shared/index';
import type { AuthUser } from '../../db/types';
import type { Env, TenantContext } from '../../env';
import {
  readScopedVaultCredential,
  sealScopedVaultCredential,
  userTotpVaultScope,
} from '../../infra/credential-storage';
import { generateBizNo } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { dispatchOpsNotification } from '../../infra/notify';
import { isEmailBlacklisted } from '../auth/auth.repo';
import { attachOrderInfoToTickets } from '../orders/order-snapshot.repo';
import {
  appendMemberTicketReply,
  closeMemberTicket,
  createSupportTicketWithFirstMessage,
  deleteUserTotpVaultRecord,
  findActiveAfterSaleTicketForOrderRepo,
  findMemberOrderForTicket,
  findMemberTicketById,
  hasActiveOrderRefundForTicketRepo,
  insertUserTotpVaultRecord,
  insertUserTotpVaultRecordsBatch,
  listMemberTickets,
  listTicketMessages,
  listUserTotpVaultRecords,
  MAX_USER_TOTP_VAULT_ITEMS,
} from './account.repo';
import {
  AFTER_SALE_BLOCKED_ORDER_STATUSES_LIST,
  hasInFlightOrderReplacementForTicketRepo,
} from './ticket-guards.repo';

function cleanBase32(input: string): string {
  const trimmed = String(input || '').trim();
  const uriMatch = trimmed.match(/[?&]secret=([^&#\s]+)/i) || trimmed.match(/^secret=([^&#\s]+)/i);
  let raw = trimmed;
  if (uriMatch) {
    try {
      raw = decodeURIComponent(uriMatch[1]);
    } catch {
      raw = uriMatch[1];
    }
  }
  return raw
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, '')
    .slice(0, 512);
}

function resolveTicketSiteAgentId(tenant: TenantContext): number {
  return tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
}

const AFTER_SALE_BLOCKED_ORDER_STATUSES = new Set<string>(AFTER_SALE_BLOCKED_ORDER_STATUSES_LIST);

/** 获取会员在当前站点的工单列表并挂载关联订单快照（严格按 siteAgentId 隔离） */
export async function getMemberTickets(env: Env, user: AuthUser, tenant: TenantContext) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const tickets = await listMemberTickets(db, user.id, resolveTicketSiteAgentId(tenant));
  const enriched = await attachOrderInfoToTickets(env, tickets, false);
  return { tickets: enriched };
}

/** 会员提交新售后/咨询工单（严格校验订单归属与质保状态） */
export async function createMemberTicket(
  env: Env,
  user: AuthUser,
  tenant: TenantContext,
  input: CreateTicketInput
) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const subject = input.subject.trim();
  const content = input.content.trim();
  const orderNo = (input.order_no || '').trim();
  const category = input.category || 'after_sale';

  if (category === 'after_sale' && !orderNo) {
    throw Errors.validation('账号售后必须关联订单号，请在右侧下拉选择或填写对应订单号');
  }

  let matchedOrder: Awaited<ReturnType<typeof findMemberOrderForTicket>> | null = null;
  if (orderNo) {
    const currentSiteAgentId = tenant.isSubAgent && tenant.agentId ? tenant.agentId : 0;
    matchedOrder = await findMemberOrderForTicket(db, orderNo, user.id, currentSiteAgentId);
    if (!matchedOrder) {
      throw Errors.notFound(`未找到归属您账号的订单 ${orderNo}，请从下拉列表选择有效订单或核对订单号`);
    }
    if (category === 'after_sale' && AFTER_SALE_BLOCKED_ORDER_STATUSES.has(matchedOrder.status)) {
      throw Errors.validation(
        matchedOrder.status === 'refunded' || matchedOrder.status === 'refunding'
          ? `订单 ${orderNo} 已处于退款流程或已完成退款，无法再发起账号售后换新申请`
          : `订单 ${orderNo} 尚未完成付款交付（当前状态：${matchedOrder.status}），无法发起账号售后换新申请`
      );
    }
    if (category === 'after_sale' && (await hasActiveOrderRefundForTicketRepo(db, orderNo))) {
      throw Errors.conflict(`订单 ${orderNo} 已处于退款流程或已完成退款，无法再发起账号售后换新申请`);
    }
  }

  const siteAgentId = matchedOrder?.agentId ? Number(matchedOrder.agentId) : resolveTicketSiteAgentId(tenant);
  if (category === 'after_sale' && orderNo) {
    if (await hasInFlightOrderReplacementForTicketRepo(db, orderNo)) {
      throw Errors.conflict(`订单 ${orderNo} 已有待确认的售后换新采购，请等待换新结果落定后再发起新工单`);
    }
    const existingActive = await findActiveAfterSaleTicketForOrderRepo(db, user.id, siteAgentId, orderNo);
    if (existingActive) {
      throw Errors.conflict(
        `订单 ${orderNo} 已有处理中的售后工单（${existingActive.ticketNo}），请在现有工单中补充说明`
      );
    }
  }
  const ticketNo = generateBizNo('TK');

  const ticketId = await createSupportTicketWithFirstMessage(db, {
    ticketNo,
    siteAgentId,
    userId: user.id,
    contactEmail: user.email,
    orderNo,
    category,
    subject: subject.slice(0, 120),
    escalatedToAdmin: siteAgentId === 0 ? 1 : 0,
    senderName: user.display_name,
    content: content.slice(0, 3000),
  });
  if (ticketId === null) {
    if (orderNo && (await hasActiveOrderRefundForTicketRepo(db, orderNo))) {
      throw Errors.conflict(`订单 ${orderNo} 已处于退款流程或已完成退款，无法再发起账号售后换新申请`);
    }
    if (orderNo && (await hasInFlightOrderReplacementForTicketRepo(db, orderNo))) {
      throw Errors.conflict(`订单 ${orderNo} 已有待确认的售后换新采购，请等待换新结果落定后再发起新工单`);
    }
    const racedActive = orderNo
      ? await findActiveAfterSaleTicketForOrderRepo(db, user.id, siteAgentId, orderNo)
      : null;
    if (racedActive) {
      throw Errors.conflict(
        `订单 ${orderNo} 已有处理中的售后工单（${racedActive.ticketNo}），请在现有工单中补充说明`
      );
    }
    throw Errors.conflict(`订单 ${orderNo} 状态已并发变更，请刷新后核对`);
  }

  const warrantyStatus = matchedOrder
    ? resolveOrderWarrantySnapshot({
        orderWarrantyType: matchedOrder.warrantyType,
        orderWarrantyDays: matchedOrder.warrantyDays,
        orderWarrantySummary: matchedOrder.warrantySummary,
        orderCreatedAt: matchedOrder.createdAt,
        orderDeliveredAt: matchedOrder.deliveredAt,
        prodWarrantyType: matchedOrder.prodWarrantyType,
        prodWarrantyDays: matchedOrder.prodWarrantyDays,
        prodWarrantySummary: matchedOrder.prodWarrantySummary,
      })
    : null;

  void dispatchOpsNotification(env, 'new_ticket', '新售后工单提醒', [
    `工单号：${ticketNo}`,
    `客户：${user.email}`,
    ...(matchedOrder
      ? [
          `关联订单：${matchedOrder.orderNo}（${matchedOrder.productTitle} · ${matchedOrder.specName}）`,
          `质保判定：${warrantyStatus?.badge_label || '未知'}`,
        ]
      : []),
    `标题：${subject}`,
  ]);

  return { ok: true, id: ticketId, ticket_no: ticketNo, warranty: warrantyStatus };
}

/** 获取单张工单详情及对话消息（严格校验 userId + siteAgentId 防水平与跨站越权） */
export async function getMemberTicketDetail(
  env: Env,
  user: AuthUser,
  tenant: TenantContext,
  ticketId: number
) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const ticket = await findMemberTicketById(db, ticketId, user.id, resolveTicketSiteAgentId(tenant));
  if (!ticket) throw Errors.notFound('工单不存在或无权查看');

  const [enrichedList, messages] = await Promise.all([
    attachOrderInfoToTickets(env, [ticket], true),
    listTicketMessages(db, ticketId),
  ]);
  return { ticket: enrichedList[0], messages };
}

/** 会员回复工单（严格绑定当前站点，已关闭工单禁止回复） */
export async function replyMemberTicket(
  env: Env,
  user: AuthUser,
  tenant: TenantContext,
  ticketId: number,
  input: ReplyTicketInput
) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const siteAgentId = resolveTicketSiteAgentId(tenant);
  const ticket = await findMemberTicketById(db, ticketId, user.id, siteAgentId);
  if (!ticket) throw Errors.notFound('工单不存在');
  if (ticket.status === 'closed') throw Errors.validation('该工单已关闭，如需继续咨询请提交新工单');

  const replied = await appendMemberTicketReply(
    db,
    ticketId,
    user.id,
    siteAgentId,
    user.display_name,
    input.content.trim().slice(0, 3000)
  );
  if (!replied) {
    if (ticket.category === 'after_sale' && ticket.order_no) {
      if (await hasActiveOrderRefundForTicketRepo(db, ticket.order_no)) {
        throw Errors.conflict('关联订单已进入退款流程，售后工单已锁定，无法继续追加回复');
      }
      const otherActive = await findActiveAfterSaleTicketForOrderRepo(
        db,
        user.id,
        siteAgentId,
        ticket.order_no
      );
      if (otherActive && otherActive.id !== ticketId) {
        throw Errors.conflict(
          `关联订单已有另一张处理中的售后工单（${otherActive.ticketNo}），请在该工单中继续跟进`
        );
      }
      if (await hasInFlightOrderReplacementForTicketRepo(db, ticket.order_no)) {
        throw Errors.conflict('该工单存在待确认的售后换新采购，请等待换新结果落定后再操作');
      }
      const latest = await findMemberTicketById(db, ticketId, user.id, siteAgentId);
      if (latest && latest.status !== 'closed') {
        throw Errors.conflict(`订单 ${ticket.order_no} 状态已并发变更，请刷新后核对`);
      }
    }
    throw Errors.validation('该工单已关闭，如需继续咨询请提交新工单');
  }
  return { ok: true };
}

/** 会员主动关闭自己在当前站点的工单 */
export async function closeOwnTicket(env: Env, user: AuthUser, tenant: TenantContext, ticketId: number) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const outcome = await closeMemberTicket(db, ticketId, user.id, resolveTicketSiteAgentId(tenant));
  if (outcome === 'not_found') throw Errors.notFound('工单不存在或无权操作');
  if (outcome === 'in_flight_replacement') {
    throw Errors.conflict('该工单存在待确认的售后换新采购，请等待换新结果落定后再关闭工单');
  }
  return { ok: true };
}

/** 查询云同步加密 2FA 密钥库并解密返回给所属会员 */
export async function listMemberTotpVault(env: Env, user: AuthUser) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const rows = await listUserTotpVaultRecords(db, user.id);
  const items = await Promise.all(
    rows.map(async (r) => ({
      id: String(r.id),
      issuer: r.issuer,
      account_name: r.accountName,
      secret: await readScopedVaultCredential(env, r.encryptedSecret, userTotpVaultScope(user.id)),
      digits: r.digits || 6,
      period: r.period || 30,
      created_at: r.createdAt,
    }))
  );
  return { items: items.filter((i) => i.secret.length >= 8) };
}

/** 新增单条加密 2FA 密钥（带单账号 100 条容量上限保护） */
export async function addMemberTotpVaultItem(env: Env, user: AuthUser, input: CreateTotpVaultInput) {
  const secret = cleanBase32(input.secret);
  if (secret.length < 8) throw Errors.validation('请输入有效的 Base32 2FA 密钥（至少 8 位）');

  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const existingRows = await listUserTotpVaultRecords(db, user.id);
  if (existingRows.length >= MAX_USER_TOTP_VAULT_ITEMS) {
    throw Errors.validation(`云端 2FA 密钥箱最多保存 ${MAX_USER_TOTP_VAULT_ITEMS} 条记录，请先清理无用条目`);
  }
  const existingSecrets = new Set(
    await Promise.all(
      existingRows.map((r) =>
        readScopedVaultCredential(env, r.encryptedSecret, userTotpVaultScope(user.id)).catch(() => '')
      )
    )
  );
  if (existingSecrets.has(secret)) {
    throw Errors.conflict('该 2FA 密钥已存在于云端密钥箱中，请勿重复添加');
  }

  const issuer = (input.issuer || 'AI 账号').trim().slice(0, 60);
  const accountName = (input.account_name || '').trim().slice(0, 120);
  const digits = input.digits === 8 ? 8 : 6;
  const period = input.period === 60 ? 60 : 30;
  const encryptedSecret = await sealScopedVaultCredential(env, userTotpVaultScope(user.id), secret);

  const id = await insertUserTotpVaultRecord(db, {
    userId: user.id,
    issuer,
    accountName,
    encryptedSecret,
    digits,
    period,
  });

  return {
    ok: true,
    item: { id: String(id), issuer, account_name: accountName, secret, digits, period },
  };
}

/** 批量导入加密 2FA 密钥（自动去重、单账号 100 条容量配额守卫与 D1 12 行/批安全分块） */
export async function batchImportMemberTotpVault(env: Env, user: AuthUser, input: BatchTotpVaultInput) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  const existingRows = await listUserTotpVaultRecords(db, user.id);
  const existingSecrets = new Set(
    await Promise.all(
      existingRows.map((r) =>
        readScopedVaultCredential(env, r.encryptedSecret, userTotpVaultScope(user.id)).catch(() => '')
      )
    )
  );

  const deduped: Array<{ raw: BatchTotpVaultInput['items'][number]; secret: string }> = [];
  for (const raw of input.items.slice(0, 50)) {
    const secret = cleanBase32(raw.secret || '');
    if (secret.length < 8 || existingSecrets.has(secret)) continue;
    existingSecrets.add(secret);
    deduped.push({ raw, secret });
  }

  if (deduped.length === 0) {
    return { ok: true, imported: 0 };
  }
  if (existingRows.length + deduped.length > MAX_USER_TOTP_VAULT_ITEMS) {
    throw Errors.validation(
      `云端 2FA 密钥箱上限为 ${MAX_USER_TOTP_VAULT_ITEMS} 条（当前已有 ${existingRows.length} 条，本次新增 ${deduped.length} 条）`
    );
  }

  const records = await Promise.all(
    deduped.map(async ({ raw, secret }) => ({
      userId: user.id,
      issuer: (raw.issuer || '导入账号').trim().slice(0, 60),
      accountName: (raw.account_name || '').trim().slice(0, 120),
      encryptedSecret: await sealScopedVaultCredential(env, userTotpVaultScope(user.id), secret),
      digits: raw.digits === 8 ? 8 : 6,
      period: raw.period === 60 ? 60 : 30,
    }))
  );

  const imported = await insertUserTotpVaultRecordsBatch(db, records);
  return { ok: true, imported };
}

/** 删除属于当前会员的 2FA 密钥条目 */
export async function deleteMemberTotpVaultItem(env: Env, user: AuthUser, id: number) {
  const db = createDb(env.DB);
  if (await isEmailBlacklisted(db, user.email)) {
    throw Errors.forbidden('该账号已被列入平台黑名单，禁止执行此操作');
  }
  await deleteUserTotpVaultRecord(db, id, user.id);
  return { ok: true };
}
