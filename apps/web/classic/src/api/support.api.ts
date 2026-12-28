import { z } from 'zod';
import { api } from '../../../shop';
import { evaluateOrderWarranty } from '../../shared/domain/warranty';
import { getStoredLocale } from '../i18n';
import type { SupportTicketRecord, TicketMessageRecord } from '../types';
import { session } from './orders.api';
import { key, yuan } from './platform';

const labels = {
  'zh-CN': [
    '会员',
    '客服',
    '工单已关闭',
    '已换新',
    '工单已更新或不能重复创建，请刷新查看。',
    '请核对订单、工单和账户权限。',
    '请求未确认，请刷新后重试。',
  ],
  'zh-TW': [
    '會員',
    '客服',
    '工單已關閉',
    '已換新',
    '工單已更新或無法重複建立，請重新整理。',
    '請核對訂單、工單與帳戶權限。',
    '請重新整理後再試。',
  ],
  en: [
    'Member',
    'Support',
    'Ticket closed',
    'Replaced',
    'The ticket has changed or already exists. Refresh to check.',
    'Check the order, ticket and access permissions.',
    'Refresh and try again.',
  ],
  ja: [
    '会員',
    'サポート',
    '受付終了',
    '交換済み',
    '更新済みのため、再読み込みしてください。',
    '注文、チケット、アクセス権を確認してください。',
    '再読み込みしてからもう一度お試しください。',
  ],
  ko: [
    '회원',
    '고객 지원',
    '문의 종료',
    '교환 완료',
    '문의가 변경되었거나 이미 존재합니다. 새로 고침하세요.',
    '주문, 문의 및 계정 권한을 확인하세요.',
    '새로 고침 후 다시 시도하세요.',
  ],
};
const action = z.enum(['close', 'message', 'replace']);
const row = z.object({
  id: z.int().positive(),
  topic: z.string(),
  escalated: z.boolean().optional(),
  subject: z.string(),
  orderId: z.uuid().nullable(),
  own: z.boolean(),
  email: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  action,
  revision: z.int().positive(),
  staff: z.boolean(),
  title: z.string().nullable(),
  sku: z.uuid().nullable(),
  price: z.string().nullable(),
  purchasedAt: z.string().nullable(),
  channel: z.string().nullable(),
  state: z.string().nullable(),
  reversed: z.boolean(),
  days: z.number().nullable(),
  finishedAt: z.string().nullable(),
  provider: z.string().nullable(),
});
const detail = row.extend({
  messages: z.array(
    z.object({
      revision: z.int().positive(),
      staff: z.boolean(),
      action,
      at: z.string(),
      body: z.string(),
    })
  ),
});
const path = '/support/tickets';
const ticketNo = (id: number) => `T${id}`;
function ticket(r: z.infer<typeof row>): SupportTicketRecord {
  const order =
    r.orderId && r.title && r.sku && r.price && r.purchasedAt && r.channel && r.state
      ? {
          order_no: r.orderId,
          product_id: key(r.sku),
          product_title: r.title,
          spec_name: '',
          quantity: 1,
          unit_price: yuan(r.price),
          total_amount: yuan(r.price),
          payment_method: r.provider ?? 'balance',
          status: r.reversed ? 'revoked' : r.state === 'claimed' ? 'delivered' : r.state,
          channel: r.channel,
          tenant_slug: null,
          contact_email: r.email,
          created_at: r.purchasedAt,
          warranty: evaluateOrderWarranty(r.finishedAt, {
            warranty_type: r.days ? 'days' : 'none',
            warranty_days: r.days ?? 0,
          }),
        }
      : null;
  return {
    id: r.id,
    ticket_no: ticketNo(r.id),
    order_no: r.orderId ?? '',
    category: r.topic,
    subject: r.subject,
    contact_email: r.email,
    site_agent_id: 0,
    user_id: null,
    escalated_to_admin: Number(!!r.escalated),
    status:
      r.escalated && r.action === 'message' && !r.reversed
        ? 'escalated'
        : r.reversed && r.topic === 'after_sale'
          ? 'closed'
          : r.action !== 'message'
            ? r.staff
              ? 'resolved'
              : 'closed'
            : r.staff
              ? 'admin_replied'
              : 'open',
    message_count: r.revision,
    last_message_id: r.revision,
    last_sender_role: r.staff ? 'admin' : 'user',
    order_info: order,
    created_at: new Date(r.createdAt).toLocaleString(getStoredLocale()),
    updated_at: new Date(r.updatedAt).toLocaleString(getStoredLocale()),
  };
}
async function request<T>(schema: z.ZodType<T>, suffix: string, body?: unknown, token?: string) {
  try {
    return await api(
      schema,
      token ?? session(),
      `${path}${suffix}`,
      body ? { method: 'POST', body: JSON.stringify(body) } : undefined
    );
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    throw new Error(
      labels[getStoredLocale()][
        code === 'CONFLICT' ? 4 : ['INVALID', 'NOT_FOUND', 'FORBIDDEN'].includes(code) ? 5 : 6
      ]
    );
  }
}
async function list(page = 1, inbox = false, token?: string) {
  const data = await request(
    z.object({ items: z.array(row), total: z.int().nonnegative() }),
    `?view=${inbox ? 'inbox' : 'own'}&page=${page - 1}`,
    undefined,
    token
  );
  return { tickets: data.items.map(ticket), total: data.total };
}
async function get(id: number, token?: string) {
  const r = await request(detail, `/${id}`, undefined, token);
  const words = labels[getStoredLocale()];
  const messages: TicketMessageRecord[] = r.messages.map((m) => ({
    id: m.revision,
    ticket_id: r.id,
    sender_role: m.staff ? 'admin' : 'user',
    sender_name: words[m.staff ? 1 : 0],
    created_at: new Date(m.at).toLocaleString(getStoredLocale()),
    content: m.body || words[m.action === 'replace' ? 3 : 2],
  }));
  return {
    ticket: ticket(r),
    messages,
    replacementMailStatus: null as string | null,
  };
}
async function create(input: { order_no?: string; category?: string; subject: string; content: string }) {
  const { id } = await request(z.object({ id: z.int().positive() }), '', {
    orderId: input.order_no || undefined,
    topic: input.category ?? 'other',
    subject: input.subject,
    body: input.content,
  });
  return { ok: true, id, ticket_no: ticketNo(id) };
}
function respond(id: number, revision: number, body: string, close: boolean, token?: string) {
  return request(
    z.object({ ok: z.literal(true) }),
    `/${id}`,
    {
      revision,
      body,
      action: close ? 'close' : 'message',
    },
    token
  );
}
export const supportApi = {
  branchReply: respond,
  list,
  create,
  get,
  reply: (id: number, revision: number, body: string) => respond(id, revision, body, false),
  close: (id: number, revision: number) => respond(id, revision, '', true),
  async adminDetail(id: number) {
    const data = await get(id);
    const order = data.ticket.order_info;
    if (
      !__ACCTHUB_SANDBOX__ &&
      order &&
      data.ticket.category === 'after_sale' &&
      order.status === 'delivered'
    ) {
      const { info, mailStatus } = await api(
        z.object({
          mailStatus: z.string().nullable(),
          info: z
            .object({
              active: z.boolean(),
              source: z.string(),
              reference: z.string(),
              cost: z.string(),
              profit: z.string(),
            })
            .nullable(),
        }),
        session(),
        `/upstream/tickets/${id}/mail`
      );
      data.replacementMailStatus = mailStatus;
      if (info)
        order.upstream_info = {
          fulfillment_source: info.source ? 'upstream' : 'local',
          upstream_source_id: null,
          upstream_source_name: info.source,
          upstream_order_no: info.reference,
          upstream_cost_total: yuan(info.cost),
          upstream_status: info.source ? 'succeeded' : '',
          upstream_error: '',
          net_profit: Number(info.profit) / 100,
          has_bindings: info.active,
        };
    }
    return data;
  },
  adminReply: (id: number, revision: number, body: string, status: 'admin_replied' | 'resolved' | 'closed') =>
    respond(id, revision, body, status !== 'admin_replied'),
  adminStatus: (id: number, revision: number, _status: 'resolved' | 'closed') =>
    respond(id, revision, '', true),
};
