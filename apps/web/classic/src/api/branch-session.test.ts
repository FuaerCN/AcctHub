import { afterEach, expect, it, vi } from 'vitest';
import { queryKeys } from '../queries/query-keys';
import { branchId, branchSlug, closeBranch, connectBranch } from './branch';
import { leave } from './platform';

vi.mock('./http', () => ({
  getAuthScope: () => 'parent',
  subscribeAuthChanges: () => undefined,
}));
vi.mock('./orders.api', () => ({ session: () => 'parent' }));
vi.mock('./platform', () => ({ leave: vi.fn(async () => undefined) }));

const agent = crypto.randomUUID();
const shops = ['east', 'west'].map((slug) => ({
  slug,
  branch: crypto.randomUUID(),
  agent,
  email: 'owner@example.invalid',
  created: '',
  brand: '同名店铺',
  domains: [],
}));
const list = () => Response.json({ items: shops, origin: '', depth: 0, shopLimit: 2 });
const login = (slug: string) => Response.json({ slug, role: 'admin', token: crypto.randomUUID() });

afterEach(async () => {
  await closeBranch();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('同名分店必须明确选择，切换后隔离订单、工单和域名缓存，未知店铺不提交密码', async () => {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/branches') return list();
    const { slug } = JSON.parse(String(init.body));
    calls.push(slug);
    return login(slug);
  });
  await connectBranch('west', 'test', '');
  expect(branchId()).toBe(shops[1].branch);
  const orders = queryKeys.agentStoreOrders();
  const ticket = queryKeys.agentTicket(3);
  const domains = queryKeys.agentDomains();
  await expect(connectBranch('unknown', 'test', '')).rejects.toThrow('FORBIDDEN');
  expect(branchSlug()).toBe('west');
  await connectBranch('east', 'test', '');
  expect(calls).toEqual(['west', 'east']);
  expect(branchId()).toBe(shops[0].branch);
  expect(queryKeys.agentStoreOrders()).not.toEqual(orders);
  expect(queryKeys.agentTicket(3)).not.toEqual(ticket);
  expect(queryKeys.agentDomains()).not.toEqual(domains);
  expect(leave).toHaveBeenCalledTimes(1);
});

it('先发后到的分店登录回执不得覆盖已完成的切店操作', async () => {
  let release!: (response: Response) => void;
  let notify!: () => void;
  const pending = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/branches') return list();
    const { slug } = JSON.parse(String(init.body));
    if (slug === 'west') {
      notify();
      return pending;
    }
    return login(slug);
  });
  const slow = connectBranch('west', 'test', '');
  await started;
  await connectBranch('east', 'test', '');
  release(login('west'));
  await expect(slow).rejects.toThrow('FORBIDDEN');
  expect(branchSlug()).toBe('east');
  expect(leave).toHaveBeenCalledTimes(1);
});
