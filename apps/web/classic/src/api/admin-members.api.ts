import { z } from 'zod';
import { api } from '../../../shop';
import type { UserAccountStatus } from '../../shared/index';
import type {
  AdminCashflowsResponse,
  AdminMembersResponse,
  AdminMemberTransactionsResponse,
} from './admin.types';
import { getAuthRevision, subscribeAuthChanges } from './http';
import { session } from './orders.api';
import { key, yuan } from './platform';

const money = z.string().regex(/^-?\d+$/);
const balances = { wallet: money, promo: money };
const member = z.object({
  buyer: z.uuid(),
  email: z.string(),
  display_name: z.string().nullable(),
  registered_at: z.string().nullable(),
  role: z.enum(['member', 'admin', 'agent']),
  suspended: z.boolean(),
  version: z.int().nonnegative(),
  note: z.string().nullable(),
  recharged: money,
  spent: money,
  orders: z.int(),
  ...balances,
});
const directory = z.object({
  summary: z.object({ users: z.int(), members: z.int(), agents: z.int(), total: z.int(), ...balances }),
  rows: z.array(member),
});
const wallet = z.object({
  account: z.object({ email: z.string(), display_name: z.string().nullable(), ...balances }),
  lines: z.array(z.object({ event: z.string(), at: z.string(), delta: money })),
});
const cashflows = z.object({
  tiers: z.array(
    z.object({
      id: z.uuid(),
      buyer: z.uuid(),
      email: z.string(),
      parent: z.string().nullable(),
      level: z.int(),
      cents: money,
      reward: money,
      at: z.string(),
    })
  ),
  deposits: z.array(z.object({ event: z.string(), cents: money, at: z.string(), email: z.string() })),
});

// 原组件使用数字键。选中时固定账号版本，后台刷新不能把已打开的确认框升级到新版本。
type Target = Pick<z.infer<typeof member>, 'email' | 'buyer' | 'version'>;
const targets = new Map<number, Target>();
if (typeof window !== 'undefined') subscribeAuthChanges(() => targets.clear());
export function memberTarget(id: number) {
  const row = targets.get(id);
  if (!row) throw new Error('STALE');
  return row;
}

async function command(
  id: number,
  action: 'credit' | 'debit' | 'freeze' | 'resume' | 'revoke',
  reason: string,
  cents = '0'
) {
  const { email, buyer, version } = memberTarget(id);
  const requestId = crypto.randomUUID();
  await api(z.object({ ok: z.literal(true) }), session(), '/finance/members', {
    method: 'POST',
    body: JSON.stringify({ requestId, buyer, email, version, reason, action, cents }),
  });
  return requestId;
}
const readWallet = (buyer: string) => api(wallet, session(), `/finance/directory/${buyer}`);
export const adminMembersApi = {
  financeCashflows: async (): Promise<AdminCashflowsResponse> => {
    const { tiers, deposits } = await api(cashflows, session(), '/finance/cashflows');
    return {
      agent_upgrades: tiers.map((t) => ({
        id: key(t.id),
        user_id: key(t.buyer),
        user_email: t.email,
        user_name: t.email.split('@')[0],
        agent_slug: null,
        agent_brand: null,
        parent_slug: t.parent,
        unlocked_tier_name: `L${t.level}`,
        payment_method: 'wallet',
        amount: yuan(t.cents),
        parent_share: yuan(t.reward),
        platform_net: yuan((BigInt(t.cents) - BigInt(t.reward)).toString()),
        created_at: t.at,
      })),
      wallet_recharges: deposits.map((d) => {
        const method = d.event.split(':')[0];
        return {
          id: d.event,
          ref_no: d.event,
          source: method === 'voucher' ? 'cdk' : 'online',
          channel: method === 'topup' ? 'stripe' : method,
          user_email: d.email,
          user_name: d.email.split('@')[0],
          amount: yuan(d.cents),
          status: 'posted',
          note: '',
          created_at: d.at,
        };
      }),
    };
  },
  listMembers: async (params?: {
    q?: string;
    role?: 'all' | 'user' | 'agent' | 'admin';
    status?: 'all' | UserAccountStatus;
    page?: number;
    page_size?: number;
  }): Promise<AdminMembersResponse> => {
    const { q = '', role = 'all', status = 'all', page = 1, page_size = 20 } = params ?? {};
    const query = new URLSearchParams({
      q,
      role: role === 'user' ? 'member' : role,
      status: status === 'blacklisted' ? 'suspended' : status,
      page: String(page),
      size: String(page_size),
    });
    const revision = getAuthRevision();
    const { summary: s, rows } = await api(directory, session(), `/finance/directory?${query}`);
    if (revision !== getAuthRevision()) throw new Error('STALE');
    return {
      page,
      page_size,
      total: s.total,
      summary: {
        total_users: s.users,
        normal_users: s.members,
        agent_users: s.agents,
        total_balance: yuan(s.wallet),
        total_promo_balance: yuan(s.promo),
      },
      items: rows.map((m) => {
        const { buyer, email, version } = m;
        const id = key(`directory:${revision}:${buyer}:${version}`);
        targets.set(id, { buyer, email, version });
        return {
          id,
          email,
          display_name: m.display_name ?? email.split('@')[0],
          role: m.role === 'member' ? 'user' : m.role,
          status: m.suspended ? 'blacklisted' : 'active',
          status_note: m.note ?? '',
          site_agent_id: 0,
          site_slug: null,
          site_brand: null,
          agent_id: null,
          agent_slug: null,
          agent_brand: null,
          agent_status: null,
          balance: yuan(m.wallet),
          promo_balance: yuan(m.promo),
          total_spent: yuan(m.spent),
          order_count: m.orders,
          total_recharged: yuan(m.recharged),
          created_at: m.registered_at ? new Date(m.registered_at).toLocaleString() : '—',
        };
      }),
    };
  },
  listMemberTransactions: async (id: number): Promise<AdminMemberTransactionsResponse> => {
    const { account, lines } = await readWallet(memberTarget(id).buyer);
    let running = BigInt(account.wallet);
    return {
      user: {
        id,
        email: account.email,
        display_name: account.display_name ?? account.email.split('@')[0],
        balance: yuan(account.wallet),
        promo_balance: yuan(account.promo),
      },
      transactions: lines.map((line) => {
        const balance_after = yuan(running.toString());
        running -= BigInt(line.delta);
        return {
          id: key(line.event),
          user_id: id,
          type: line.event.split(':')[0],
          amount: yuan(line.delta),
          balance_after,
          ref_no: line.event,
          note: '',
          created_at: line.at,
        };
      }),
    };
  },
  adjustMemberBalance: async (id: number, { amount, reason }: { amount: number; reason: string }) => {
    const cents = Math.round(Math.abs(amount) * 100);
    if (
      !Number.isSafeInteger(cents) ||
      cents === 0 ||
      cents > 10000000 ||
      reason.trim().length < 2 ||
      reason.trim().length > 180 ||
      cents / 100 !== Math.abs(amount)
    )
      throw new Error('INVALID');
    const token = session();
    const buyer = memberTarget(id).buyer;
    const requestId = await command(id, amount > 0 ? 'credit' : 'debit', reason.trim(), String(cents));
    const latest = await api(wallet, token, `/finance/directory/${buyer}`).catch(() => null);
    return { ok: true, ref_no: `adjust:${requestId}`, balance: latest ? yuan(latest.account.wallet) : null };
  },
  revokeMemberSessions: async (id: number) => {
    await command(id, 'revoke', '管理员撤销会员会话及代理密钥');
    return { ok: true };
  },
  updateMemberStatus: async (
    id: number,
    { status, reason }: { status: UserAccountStatus; reason?: string }
  ) => {
    const freeze = status === 'blacklisted';
    await command(
      id,
      freeze ? 'freeze' : 'resume',
      reason?.trim() || (freeze ? '管理员冻结会员账号' : '管理员恢复会员账号')
    );
    return { ok: true, status };
  },
  deleteMember: (userId: number) => {
    const { buyer, version } = memberTarget(userId);
    return api(z.object({ ok: z.literal(true) }), session(), `/finance/directory/${buyer}`, {
      method: 'DELETE',
      body: JSON.stringify({ version }),
    });
  },
};
