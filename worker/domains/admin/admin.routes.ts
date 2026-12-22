import {
  adminAuditLogsQuerySchema,
  adminAuthorizeDomainSchema,
  adminSaasPolicySchema,
  positiveIntIdParamSchema,
  reorderIdsInputSchema,
  testMailInputSchema,
  updateMailConfigInputSchema,
} from '@shared/index';
import type { Context } from 'hono';
import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { z } from 'zod';
import type { AppBindings } from '../../env';
import { buildAdminAuditCsv, queryAdminAuditLogs } from '../../infra/audit';
import { Errors } from '../../infra/errors';
import { EDGE_CACHE_SKIP_INVALIDATION_HEADER, getClientIp } from '../../infra/security';
import { parseJsonBody, parseQueryParams, parseRouteParams } from '../../middleware/validate.middleware';
import {
  buildFinanceReconciliationCsv,
  getAdminCashflows,
  getFinanceReconciliation,
} from '../finance/finance.service';
import { syncLiveExchangeRates } from '../payment/payment.fx';
import { getOrderRefund, getRefundPolicy, saveRefundPolicy } from '../refund/refund.service';
import { adminAuthorizeDomain, listAdminDomains } from '../tenant/domain-auth.service';
import {
  createCategory,
  createCategoryGroup,
  deleteAdminDownlinePopupHistory,
  deleteCategory,
  deleteCategoryGroup,
  getAdminOverview,
  getAdminSaasPolicy,
  reorderCategories,
  reorderCategoryGroups,
  updateAdminSaasPolicy,
  updateCategory,
  updateCategoryGroup,
  updateSaasConfig,
  updateSiteSettings,
} from './admin.catalog.service';
import { adminMembersRoutes } from './admin.members.routes';
import {
  createAdminAgentTier,
  createAdminCoupon,
  deleteAdminAgentTier,
  deleteAdminCdk,
  deleteAdminCoupon,
  generateAdminCdks,
  previewAdminAgentTierLoss,
  refundAdminOrder,
  reviewAgentWithdrawal,
  updateAdminAgent,
  updateAdminAgentTier,
  updateAdminCoupon,
} from './admin.ops.service';
import { adminOrdersCardsRoutes } from './admin.orders-cards.routes';
import {
  createAdminProduct,
  deleteAdminProduct,
  deleteAdminProductCard,
  importAdminProductCards,
  listAdminProductCards,
  updateAdminProduct,
} from './admin.product.service';
import {
  adminCardIdParamSchema,
  adminCreateAgentTierSchema,
  adminCreateAnnouncementSchema,
  adminCreateCategorySchema,
  adminCreateCouponSchema,
  adminCreateGroupSchema,
  adminCreateHelpSchema,
  adminCreateProductSchema,
  adminDomainsQuerySchema,
  adminFinanceDaysQuerySchema,
  adminGenerateCdksSchema,
  adminImportProductCardsSchema,
  adminPaymentPluginParamSchema,
  adminRefundOrderSchema,
  adminRefundPolicySchema,
  adminReplyTicketSchema,
  adminReviewWithdrawalSchema,
  adminSaasConfigSchema,
  adminSettingsUpdateSchema,
  adminTierLossPreviewQuerySchema,
  adminUpdateAgentSchema,
  adminUpdateAgentTierSchema,
  adminUpdateAnnouncementSchema,
  adminUpdateCategorySchema,
  adminUpdateCouponSchema,
  adminUpdateGroupSchema,
  adminUpdateHelpSchema,
  adminUpdateNotifyConfigSchema,
  adminUpdatePaymentPluginSchema,
  adminUpdateProductSchema,
  adminUpdateTicketStatusSchema,
  downlinePopupHistoryParamSchema,
  orderNoParamSchema,
} from './admin.schemas';
import {
  createAdminAnnouncement,
  createAdminHelpArticle,
  deleteAdminAnnouncement,
  deleteAdminHelpArticle,
  getAdminMailConfig,
  getAdminTicketDetail,
  replyAdminTicket,
  resendAdminOrderEmail,
  saveAdminMailConfig,
  sendAdminMailTest,
  sendAdminNotifyTest,
  updateAdminAnnouncement,
  updateAdminHelpArticle,
  updateAdminNotifyConfig,
  updateAdminPaymentPlugin,
  updateAdminTicketStatus,
} from './admin.support.service';

export const adminRoutes = new Hono<AppBindings>();

async function parseOptionalJsonBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  const rawText = await c.req.text();
  let raw: unknown = {};
  if (rawText.trim()) {
    try {
      raw = JSON.parse(rawText);
    } catch {
      throw Errors.validation('请求体必须为合法的 JSON 格式');
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw Errors.validation(first?.message || '请求参数校验失败', parsed.error.issues);
  }
  return parsed.data;
}

// 概览与基础/SaaS 配置
adminRoutes.get('/overview', async (c) => c.json(await getAdminOverview(c.env)));

adminRoutes.put('/settings', async (c) => {
  const body = await parseJsonBody(c, adminSettingsUpdateSchema);
  return c.json(await updateSiteSettings(c.env, body));
});

adminRoutes.delete('/downline-popup-history/:historyId', async (c) => {
  const { historyId } = parseRouteParams(c, downlinePopupHistoryParamSchema);
  return c.json(await deleteAdminDownlinePopupHistory(c.env, historyId));
});

adminRoutes.put('/saas-config', async (c) => {
  const body = await parseJsonBody(c, adminSaasConfigSchema);
  return c.json(await updateSaasConfig(c.env, body));
});

// 一级大类与二级分类 CRUD
adminRoutes.post('/groups', async (c) => {
  const body = await parseJsonBody(c, adminCreateGroupSchema);
  return c.json(await createCategoryGroup(c.env, body));
});

adminRoutes.put('/groups/reorder', async (c) => {
  const body = await parseJsonBody(c, reorderIdsInputSchema);
  return c.json(await reorderCategoryGroups(c.env, body.ordered_ids));
});

adminRoutes.put('/groups/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateGroupSchema);
  return c.json(await updateCategoryGroup(c.env, id, body));
});

adminRoutes.delete('/groups/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteCategoryGroup(c.env, id));
});

adminRoutes.post('/categories', async (c) => {
  const body = await parseJsonBody(c, adminCreateCategorySchema);
  return c.json(await createCategory(c.env, body));
});

adminRoutes.put('/categories/reorder', async (c) => {
  const body = await parseJsonBody(c, reorderIdsInputSchema);
  return c.json(await reorderCategories(c.env, body.ordered_ids));
});

adminRoutes.put('/categories/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateCategorySchema);
  return c.json(await updateCategory(c.env, id, body));
});

adminRoutes.delete('/categories/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteCategory(c.env, id));
});

// 商品与卡密库管理
adminRoutes.post('/products', async (c) => {
  const body = await parseJsonBody(c, adminCreateProductSchema);
  const res = await createAdminProduct(c.env, body);
  return c.json(res.body, res.status as ContentfulStatusCode);
});

adminRoutes.put('/products/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateProductSchema);
  const res = await updateAdminProduct(c.env, id, body);
  return c.json(res.body, res.status as ContentfulStatusCode);
});

adminRoutes.delete('/products/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminProduct(c.env, id));
});

adminRoutes.get('/products/:id/cards', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await listAdminProductCards(c.env, id));
});

adminRoutes.delete('/cards/:cardId', async (c) => {
  const { cardId } = parseRouteParams(c, adminCardIdParamSchema);
  return c.json(await deleteAdminProductCard(c.env, cardId));
});

adminRoutes.post('/products/:id/cards', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminImportProductCardsSchema);
  const data = await importAdminProductCards(c.env, id, body, (job) => {
    try {
      c.executionCtx?.waitUntil(job);
    } catch {
      void job;
    }
  });
  return c.json(data);
});

// 公告与帮助中心 CRUD
adminRoutes.post('/announcements', async (c) => {
  const body = await parseJsonBody(c, adminCreateAnnouncementSchema);
  return c.json(await createAdminAnnouncement(c.env, body));
});

adminRoutes.put('/announcements/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateAnnouncementSchema);
  return c.json(await updateAdminAnnouncement(c.env, id, body));
});

adminRoutes.delete('/announcements/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminAnnouncement(c.env, id));
});

adminRoutes.post('/help', async (c) => {
  const body = await parseJsonBody(c, adminCreateHelpSchema);
  return c.json(await createAdminHelpArticle(c.env, body));
});

adminRoutes.put('/help/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateHelpSchema);
  return c.json(await updateAdminHelpArticle(c.env, id, body));
});

adminRoutes.delete('/help/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminHelpArticle(c.env, id));
});

// 代理管理、等级防亏与 SaaS 域名授权
adminRoutes.put('/agents/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateAgentSchema);
  const res = await updateAdminAgent(c.env, id, body);
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(res);
});

// SaaS 多租户域名授权与全局多租户开关策略
adminRoutes.get('/domains', async (c) => {
  c.header('Cache-Control', 'no-store');
  const query = parseQueryParams(c, adminDomainsQuerySchema);
  return c.json(await listAdminDomains(c.env, query.status));
});

adminRoutes.post('/domains/:id/authorize', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminAuthorizeDomainSchema);
  const adminUser = c.get('user');
  const res = await adminAuthorizeDomain(c.env, adminUser?.id ?? 0, id, body);
  c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  return c.json(res);
});

adminRoutes.get('/saas-policy', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await getAdminSaasPolicy(c.env));
});

adminRoutes.put('/saas-policy', async (c) => {
  const body = await parseJsonBody(c, adminSaasPolicySchema);
  return c.json(await updateAdminSaasPolicy(c.env, body));
});

adminRoutes.get('/agent-tiers/loss-preview', async (c) => {
  c.header('Cache-Control', 'no-store');
  const query = parseQueryParams(c, adminTierLossPreviewQuerySchema);
  return c.json(
    await previewAdminAgentTierLoss(c.env, {
      code: query.code,
      discountRate: String(query.discount_rate),
    })
  );
});

adminRoutes.get('/agent-tiers/:id/loss-preview', async (c) => {
  c.header('Cache-Control', 'no-store');
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const query = parseQueryParams(c, adminTierLossPreviewQuerySchema);
  return c.json(
    await previewAdminAgentTierLoss(c.env, {
      id,
      discountRate: String(query.discount_rate),
    })
  );
});

adminRoutes.post('/agent-tiers', async (c) => {
  const body = await parseJsonBody(c, adminCreateAgentTierSchema);
  const res = await createAdminAgentTier(c.env, {
    code: body.code ?? '',
    name: body.name,
    level_rank: body.level_rank ?? 1,
    min_recharge: body.min_recharge ?? 100,
    discount_rate: body.discount_rate ?? 0.9,
    commission_rate: body.commission_rate ?? 0,
    sub_override_rate: body.sub_override_rate,
    max_sub_agents: body.max_sub_agents,
    allow_custom_domain: body.allow_custom_domain,
    max_custom_domains: body.max_custom_domains,
    allow_private_products: body.allow_private_products,
    allow_own_payment: body.allow_own_payment,
    badge_color: body.badge_color,
    perks: body.perks,
    loss_confirmation: body.loss_confirmation,
  });
  return c.json(res.body, res.status as ContentfulStatusCode);
});

adminRoutes.put('/agent-tiers/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateAgentTierSchema);
  const res = await updateAdminAgentTier(c.env, id, body);
  return c.json(res.body, res.status as ContentfulStatusCode);
});

adminRoutes.delete('/agent-tiers/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminAgentTier(c.env, id));
});

// 订单退款、提现审核、优惠券与 CDK
adminRoutes.get('/refund-policy', async (c) => c.json(await getRefundPolicy(c.env)));

adminRoutes.put('/refund-policy', async (c) => {
  const body = await parseJsonBody(c, adminRefundPolicySchema);
  return c.json(await saveRefundPolicy(c.env, body.mode));
});

adminRoutes.get('/orders/:orderNo/refund', async (c) => {
  const { orderNo } = parseRouteParams(c, orderNoParamSchema);
  return c.json(await getOrderRefund(c.env, orderNo));
});

adminRoutes.post('/orders/:orderNo/refund', async (c) => {
  const { orderNo } = parseRouteParams(c, orderNoParamSchema);
  const body = await parseOptionalJsonBody(c, adminRefundOrderSchema);
  return c.json(await refundAdminOrder(c.env, orderNo, body));
});

adminRoutes.put('/withdrawals/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminReviewWithdrawalSchema);
  return c.json(await reviewAgentWithdrawal(c.env, id, body));
});

adminRoutes.post('/coupons', async (c) => {
  const body = await parseJsonBody(c, adminCreateCouponSchema);
  return c.json(await createAdminCoupon(c.env, body));
});

adminRoutes.put('/coupons/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateCouponSchema);
  return c.json(await updateAdminCoupon(c.env, id, body.is_active));
});

adminRoutes.delete('/coupons/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminCoupon(c.env, id));
});

adminRoutes.post('/cdks/generate', async (c) => {
  const body = await parseJsonBody(c, adminGenerateCdksSchema);
  return c.json(await generateAdminCdks(c.env, body));
});

adminRoutes.delete('/cdks/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await deleteAdminCdk(c.env, id));
});

// 工单总控、运营通知、发卡邮箱与支付插件
adminRoutes.get('/tickets/:id', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  return c.json(await getAdminTicketDetail(c.env, id));
});

adminRoutes.post('/tickets/:id/reply', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminReplyTicketSchema);
  return c.json(await replyAdminTicket(c.env, id, body));
});

adminRoutes.put('/tickets/:id/status', async (c) => {
  const { id } = parseRouteParams(c, positiveIntIdParamSchema);
  const body = await parseJsonBody(c, adminUpdateTicketStatusSchema);
  const adminUser = c.get('user');
  return c.json(
    await updateAdminTicketStatus(c.env, id, body.status, {
      actorUserId: adminUser?.id ?? 0,
      actorEmail: adminUser?.email ?? 'admin',
      actorRole: adminUser?.role ?? 'admin',
      ip: getClientIp(c.req.raw, c.env),
      userAgent: c.req.header('User-Agent') || '',
      requestId: c.get('requestId'),
    })
  );
});

adminRoutes.put('/notify-config', async (c) => {
  const body = await parseJsonBody(c, adminUpdateNotifyConfigSchema);
  const adminUser = c.get('user');
  return c.json(
    await updateAdminNotifyConfig(c.env, body, {
      actorUserId: adminUser?.id ?? 0,
      actorEmail: adminUser?.email ?? 'admin',
      actorRole: adminUser?.role ?? 'admin',
      ip: getClientIp(c.req.raw, c.env),
      userAgent: c.req.header('User-Agent') || '',
      requestId: c.get('requestId'),
    })
  );
});

adminRoutes.post('/notify-test', async (c) => c.json(await sendAdminNotifyTest(c.env)));

adminRoutes.get('/mail-config', async (c) => c.json(await getAdminMailConfig(c.env)));

adminRoutes.put('/mail-config', async (c) => {
  const body = await parseJsonBody(c, updateMailConfigInputSchema);
  return c.json(await saveAdminMailConfig(c.env, body));
});

adminRoutes.post('/mail-test', async (c) => {
  const body = await parseJsonBody(c, testMailInputSchema);
  return c.json(await sendAdminMailTest(c.env, body.to_email));
});

adminRoutes.post('/orders/:orderNo/resend-email', async (c) => {
  const { orderNo } = parseRouteParams(c, orderNoParamSchema);
  return c.json(await resendAdminOrderEmail(c.env, orderNo, new URL(c.req.url).origin));
});

adminRoutes.put('/payment-plugins/:id', async (c) => {
  const { id } = parseRouteParams(c, adminPaymentPluginParamSchema);
  const body = await parseJsonBody(c, adminUpdatePaymentPluginSchema);
  return c.json(await updateAdminPaymentPlugin(c.env, id, body));
});

adminRoutes.post('/payment-plugins/sync-fx', async (c) => {
  const result = await syncLiveExchangeRates(c.env, { force: true });
  if (result.skipped || !result.ok) {
    c.header(EDGE_CACHE_SKIP_INVALIDATION_HEADER, '1');
  }
  return c.json(result);
});

// 财务对账中心、全店资金流水与 CSV 明细导出
adminRoutes.get('/finance/reconciliation', async (c) => {
  const query = parseQueryParams(c, adminFinanceDaysQuerySchema);
  return c.json(
    await getFinanceReconciliation(c.env, query.days !== undefined ? String(query.days) : undefined)
  );
});

adminRoutes.get('/finance/cashflows', async (c) => {
  c.header('Cache-Control', 'no-store');
  return c.json(await getAdminCashflows(c.env));
});

adminRoutes.get('/finance/reconciliation/csv', async (c) => {
  const query = parseQueryParams(c, adminFinanceDaysQuerySchema);
  const { filename, csvBody } = await buildFinanceReconciliationCsv(
    c.env,
    query.days !== undefined ? String(query.days) : undefined
  );
  return new Response(csvBody, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'private, no-store',
    },
  });
});

// 全站会员管理、拉黑/删除、重置密码与人工余额调账子路由
adminRoutes.route('/members', adminMembersRoutes);

// 订单高级检索/详情/风控放行/人工发货补单 + 卡密反查/导出 TXT 子路由
adminRoutes.route('/', adminOrdersCardsRoutes);

// 运营总控敏感操作审计日志查询与 CSV 导出
adminRoutes.get('/audit-logs', async (c) => {
  const query = parseQueryParams(c, adminAuditLogsQuerySchema);
  const logs = await queryAdminAuditLogs(c.get('db'), query);
  return c.json({ logs });
});

adminRoutes.get('/audit-logs/csv', async (c) => {
  const query = parseQueryParams(c, adminAuditLogsQuerySchema);
  const logs = await queryAdminAuditLogs(c.get('db'), { ...query, limit: 200 });
  const csvBody = buildAdminAuditCsv(logs);
  return new Response(csvBody, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="accthub-admin-audit-logs.csv"',
      'Cache-Control': 'private, no-store',
    },
  });
});
