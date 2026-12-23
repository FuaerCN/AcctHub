import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentPricingProductRow } from '../../api/agent.api';
import { shouldRetireCheckoutProofOnCashierClose } from '../../components/AsyncCashierModal';
import { I18nProvider } from '../../i18n';
import { storefrontZhCN } from '../../i18n/namespaces/storefront/zh-CN';
import { queryKeys } from '../../queries/query-keys';
import type { BootstrapPayload, OrderRecord, PaymentIntentInfo, Product, UserProfile } from '../../types';
import { AdminMembersTab } from '../admin/AdminMembersTab';
import { resolveClampedServerPage } from '../admin/admin-order-status';
import {
  filterAgentPricingProducts,
  pruneStaleSetKeys,
  reconcilePricingDrafts,
} from '../agent/pricing/agent-pricing-helpers';

const createOrderMock = vi.fn();
const recoverCheckoutMock = vi.fn();
const validateCouponMock = vi.fn();
const checkoutPreviewMock = vi.fn();

vi.mock('../../i18n/namespaces/storefront', () => ({
  useStorefrontI18n: () => storefrontZhCN,
}));

vi.mock('../../queries/orders.queries', () => ({
  useCreateOrderMutation: () => ({ mutateAsync: createOrderMock, isPending: false }),
  useRecoverCheckoutMutation: () => ({ mutateAsync: recoverCheckoutMock, isPending: false }),
}));

vi.mock('../../queries/storefront.queries', () => ({
  useValidateCouponMutation: () => ({ mutateAsync: validateCouponMock, isPending: false }),
  useCheckoutPreviewMutation: () => ({ mutateAsync: checkoutPreviewMock, isPending: false }),
  useRestockSubscribeMutation: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

function installMemorySessionStorage() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (key: string) => (store.has(key) ? (store.get(key) ?? null) : null),
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (idx: number) => Array.from(store.keys())[idx] ?? null,
    get length() {
      return store.size;
    },
  };
  vi.stubGlobal('sessionStorage', storage);
  return storage;
}

function createStatefulReactMock() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ value: unknown; deps?: readonly unknown[] }> = [];
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: (() => void) | undefined }> = [];
  const pendingEffects: Array<{
    idx: number;
    fn: () => (() => void) | undefined;
    deps?: readonly unknown[];
  }> = [];

  let stateIdx = 0;
  let refIdx = 0;
  let memoIdx = 0;
  let effectIdx = 0;
  let dirty = false;

  const depsChanged = (prev?: readonly unknown[], next?: readonly unknown[]) => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return prev.some((v, i) => !Object.is(v, next[i]));
  };

  vi.doMock('react', async (load) => {
    const react = await load<typeof import('react')>();
    const fallbackCreateContext = <T>(defaultValue: T) => ({
      _currentValue: defaultValue,
      Provider: ({ children }: { children?: unknown }) => children,
      Consumer: ({ children }: { children?: (val: T) => unknown }) => children?.(defaultValue),
    });
    return {
      ...react,
      createContext: react.createContext ?? fallbackCreateContext,
      useContext: react.useContext ?? ((ctx: { _currentValue?: unknown }) => ctx?._currentValue),
      useState: <T>(initial: T | (() => T)) => {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
        }
        const setState = (next: T | ((prev: T) => T)) => {
          const prevVal = states[idx] as T;
          const nextVal = typeof next === 'function' ? (next as (prev: T) => T)(prevVal) : next;
          if (!Object.is(prevVal, nextVal)) {
            states[idx] = nextVal;
            dirty = true;
          }
        };
        return [states[idx] as T, setState] as const;
      },
      useRef: <T>(initial: T) => {
        const idx = refIdx++;
        if (!(idx in refs)) refs[idx] = { current: initial };
        return refs[idx] as { current: T };
      },
      useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          memos[idx] = { value: factory(), deps };
        }
        return memos[idx].value as T;
      },
      useEffect: (fn: () => (() => void) | undefined, deps?: readonly unknown[]) => {
        const idx = effectIdx++;
        const prev = effects[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          pendingEffects.push({ idx, fn, deps });
        }
      },
    };
  });

  return function createRunner<TProps, TResult>(renderHook: (props: TProps) => TResult) {
    let latestProps!: TProps;
    let latestResult!: TResult;

    const renderOnce = () => {
      stateIdx = 0;
      refIdx = 0;
      memoIdx = 0;
      effectIdx = 0;
      pendingEffects.length = 0;
      dirty = false;
      latestResult = renderHook(latestProps);
    };

    const flush = () => {
      for (let round = 0; round < 20; round++) {
        renderOnce();
        const batch = pendingEffects.splice(0, pendingEffects.length);
        for (const item of batch) {
          const prevCleanup = effects[item.idx]?.cleanup;
          if (typeof prevCleanup === 'function') prevCleanup();
          const nextCleanup = item.fn();
          effects[item.idx] = { deps: item.deps, cleanup: nextCleanup };
        }
        if (!dirty) break;
      }
    };

    return {
      mount(props: TProps): TResult {
        latestProps = props;
        flush();
        return latestResult;
      },
      rerender(nextProps?: TProps): TResult {
        if (nextProps !== undefined) latestProps = nextProps;
        flush();
        return latestResult;
      },
      flush(): TResult {
        flush();
        return latestResult;
      },
      current(): TResult {
        return latestResult;
      },
    };
  };
}

function makeProduct(id = 330): Product {
  return {
    id,
    category_id: 1,
    slug: `item-${id}`,
    title: `Item ${id}`,
    title_en: `Item ${id}`,
    subtitle: '',
    subtitle_en: '',
    icon_key: 'sparkles',
    accent_color: '#D97757',
    price: 50,
    base_price: 50,
    original_price: 50,
    wholesale_price: 45,
    available_stock: 20,
    stock_label: '充足',
    stock_mode: 'cards',
    spec_stock: { std: 10, pro: 15 },
    seat_total: 0,
    seat_used: 0,
    summary_markdown: '',
    detail_markdown: '',
    risk_notice: '',
    faq: [],
    custom_fields: [],
    tags: [],
    specs: [
      { id: 'std', name: 'Standard', base_price: 50, price: 50, original_price: 50 },
      { id: 'pro', name: 'Pro', base_price: 120, price: 120, original_price: 120 },
    ],
    tier_pricing: [],
    group_buy: {
      enabled: true,
      price: 35,
      size: 2,
      hours: 12,
    },
    delivery_type: 'auto',
    warranty_type: 'none',
    allow_card_selection: true,
    card_select_fee: 8,
    is_featured: false,
    is_active: true,
    sort_order: 0,
    sales_count: 0,
  };
}

const baseBootstrap = {
  tenant: { isSubAgent: false, agentId: null },
  payment_methods: [
    { id: 'epay', name: 'Epay', description: '', enabled: true, is_tenant_own: false, fee_rate_pct: 0 },
    { id: 'balance', name: 'Balance', description: '', enabled: true, is_tenant_own: false, fee_rate_pct: 0 },
  ],
  tenant_payment_methods: [],
} as unknown as BootstrapPayload;

function makeUser(id: number, email: string): UserProfile {
  return {
    id,
    email,
    display_name: `User-${id}`,
    role: 'user',
    balance: 300,
    total_recharged: 300,
    promo_balance: 20,
    agent: null,
    agent_tier: null,
  } as unknown as UserProfile;
}

describe('Wave 33：前端结账状态机跨规格/跨会话/过期凭据收敛与工作台高频交互性能回归', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    createOrderMock.mockReset();
    recoverCheckoutMock.mockReset();
    validateCouponMock.mockReset();
    checkoutPreviewMock.mockReset();
  });

  it('1. 切换规格原子清空前序规格的自选靓号卡与选号费并解锁最大可购件数', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    const runner = createRunner(() =>
      useProductCheckout({
        product: makeProduct(),
        bootstrap: baseBootstrap,
        user: makeUser(11, 'alice@example.com'),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    runner.mount(undefined);
    runner.current().selectCard(701, 8);
    runner.flush();
    expect(runner.current().selectedCardId).toBe(701);
    expect(runner.current().cardSelectFee).toBe(8);
    expect(runner.current().totalAmount).toBe(58);
    expect(runner.current().maxBuyQty).toBe(1);

    // 切换至 pro 规格：立即清除属于 std 规格的 cardId=701 与 ¥8 选号费，恢复 pro 规格库存上限 15
    runner.current().setSelectedSpecId('pro');
    runner.flush();
    expect(runner.current().selectedSpecId).toBe('pro');
    expect(runner.current().selectedCardId).toBeNull();
    expect(runner.current().cardSelectFee).toBe(0);
    expect(runner.current().totalAmount).toBe(120);
    expect(runner.current().maxBuyQty).toBe(15);

    createOrderMock.mockResolvedValueOnce({
      order: {
        order_no: 'AH-W33-1',
        public_order_no: 'AHQ-W33-1',
        status: 'delivered',
        contact_email: 'alice@example.com',
      },
      balance: 180,
    });
    runner.current().setPaymentMethod('balance');
    runner.flush();
    await runner.current().handleCheckout();
    expect(createOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        spec_id: 'pro',
        selected_card_id: undefined,
      })
    );
  });

  it('2. 异步验券在途切换拼团模式或切换/退出登录账号时，过期验券响应与旧会话券折扣立即作废', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    let resolveFirstCoupon!: (v: unknown) => void;
    validateCouponMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstCoupon = resolve;
        })
    );

    const alice = makeUser(11, 'alice@example.com');
    const bob = makeUser(22, 'bob@example.com');
    const runner = createRunner(({ user }: { user: UserProfile | null }) =>
      useProductCheckout({
        product: makeProduct(),
        bootstrap: baseBootstrap,
        user,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    runner.mount({ user: alice });
    runner.current().setCouponInput('REG20');
    runner.flush();

    // (A) 常规模式发起异步验券，未返回前切换至开团模式 -> 在途响应返回后不会复活污染拼团价
    const inFlightModeSwitch = runner.current().handleApplyCoupon();
    runner.flush();
    expect(runner.current().validatingCoupon).toBe(true);

    runner.current().selectGroupBuyMode('start');
    runner.flush();
    expect(runner.current().validatingCoupon).toBe(false);

    resolveFirstCoupon({ coupon: { code: 'REG20', name: '常规减20' }, discount_amount: 20 });
    await inFlightModeSwitch;
    runner.flush();
    expect(runner.current().appliedCoupon).toBeNull();
    expect(runner.current().totalAmount).toBe(35);

    // (B) Alice 成功应用优惠券后切换为 Bob 或退出为游客 -> 旧账号已应用的优惠券与在途请求立即吊销
    runner.current().selectGroupBuyMode('regular');
    runner.flush();
    validateCouponMock.mockResolvedValueOnce({
      coupon: { code: 'ALICE15', name: 'Alice专属券' },
      discount_amount: 15,
    });
    await runner.current().handleApplyCoupon();
    runner.flush();
    expect(runner.current().appliedCoupon?.code).toBe('ALICE15');
    expect(runner.current().totalAmount).toBe(35);

    let resolveAliceSecond!: (v: unknown) => void;
    validateCouponMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAliceSecond = resolve;
        })
    );
    const inFlightUserSwitch = runner.current().handleApplyCoupon();
    runner.flush();

    runner.rerender({ user: bob });
    expect(runner.current().appliedCoupon).toBeNull();
    expect(runner.current().validatingCoupon).toBe(false);
    expect(runner.current().totalAmount).toBe(50);

    resolveAliceSecond({ coupon: { code: 'ALICE15', name: 'Alice专属券' }, discount_amount: 15 });
    await inFlightUserSwitch;
    runner.flush();
    expect(runner.current().appliedCoupon).toBeNull();
  });

  it('3. 恢复或重放已过期支付单时立即退役陈旧 CheckoutProof 且不误报“已付款交付中”，收银台终态关闭自动解锁新单', async () => {
    const storage = installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const [
      { getCurrentHostScope },
      { toast: freshToast },
      { createFreshCheckoutProof, saveCheckoutProof },
      { notifyOrderCompletionToast: freshNotifyToast },
      { useProductCheckout },
    ] = await Promise.all([
      import('../../api/http'),
      import('../../lib/toast'),
      import('./checkout-proof'),
      import('./orderCompletionToast'),
      import('./useProductCheckout'),
    ]);

    const infoSpy = vi.spyOn(freshToast, 'info').mockImplementation(() => '');
    const warnSpy = vi.spyOn(freshToast, 'warning').mockImplementation(() => '');
    const onDelivered = vi.fn();
    const onRequirePayment = vi.fn();

    const product = makeProduct(331);
    const alice = makeUser(11, 'alice@example.com');
    const scopeKey = `accthub.checkout.${getCurrentHostScope()}.11.331`;
    saveCheckoutProof(scopeKey, createFreshCheckoutProof());

    const expiredIntent: PaymentIntentInfo = {
      intent_no: 'PAY-W33-EXPIRED-1',
      biz_type: 'order',
      provider: 'epay',
      currency: 'CNY',
      amount_cny: 50,
      pay_amount: 50,
      pay_url: '',
      qr_content: '',
      status: 'expired',
      fulfill_status: 'pending',
      expires_at: '2026-12-01T00:00:00Z',
    };

    recoverCheckoutMock.mockResolvedValueOnce({
      found: true,
      order: {
        order_no: 'AH-W33-EXP',
        public_order_no: 'AHQ-W33-EXP',
        status: 'pending_payment',
        contact_email: 'alice@example.com',
      },
      payment_intent: expiredIntent,
    });

    const runner = createRunner(() =>
      useProductCheckout({
        product,
        bootstrap: baseBootstrap,
        user: alice,
        onDelivered,
        onRequirePayment,
      })
    );

    runner.mount(undefined);
    expect(runner.current().canRecover).toBe(true);

    await runner.current().handleRecoverCheckout();
    runner.flush();

    // 陈旧幂等凭据已清理，打开收银台展示已过期提示，不会触发 onDelivered 或误报“已付款正在出卡”
    expect(runner.current().canRecover).toBe(false);
    expect(storage.getItem(scopeKey)).toBeNull();
    expect(onRequirePayment).toHaveBeenCalledWith(expiredIntent);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();

    // notifyOrderCompletionToast 仅对真实已付款处理中状态发 info，对终态异常/未付单发 warning
    freshNotifyToast(
      {
        order_no: 'AH-1',
        public_order_no: 'AHQ-1',
        status: 'grouping',
        contact_email: 'a@b.c',
      } as OrderRecord,
      { isSignedIn: true, sf: storefrontZhCN }
    );
    expect(infoSpy).toHaveBeenCalledTimes(1);

    freshNotifyToast(
      {
        order_no: 'AH-2',
        public_order_no: 'AHQ-2',
        status: 'fulfillment_failed',
        contact_email: 'a@b.c',
      } as OrderRecord,
      { isSignedIn: true, sf: storefrontZhCN }
    );
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // AsyncCashierModal 关闭时凭据退役判定矩阵
    expect(shouldRetireCheckoutProofOnCashierClose({ ...expiredIntent, status: 'pending' }, null)).toBe(
      false
    );
    expect(
      shouldRetireCheckoutProofOnCashierClose(
        { ...expiredIntent, status: 'paid', fulfill_status: 'processing' },
        { status: 'upstream_pending' } as OrderRecord
      )
    ).toBe(false);
    expect(shouldRetireCheckoutProofOnCashierClose(expiredIntent, null)).toBe(true);
    expect(
      shouldRetireCheckoutProofOnCashierClose(
        { ...expiredIntent, status: 'paid', fulfill_status: 'failed' },
        { status: 'fulfillment_failed' } as OrderRecord
      )
    ).toBe(true);
  });

  it('4. 工作台定价下架 SKU 自动清扫、零分配筛选快路径、末页突变自动钳位与会员管理 RBAC 调账按钮对齐', () => {
    // 4.1 reconcilePricingDrafts + pruneStaleSetKeys 清理总部已删除的 SKU 且无变更时保持 Set 引用稳定
    const lastServer: Record<string, string> = {};
    const forceSync = new Set<string>();
    const itemsA: AgentPricingProductRow[] = [
      {
        product_id: 1,
        title: 'ChatGPT Plus',
        original_title: 'ChatGPT Plus',
        subtitle: '',
        original_subtitle: '',
        original_detail_markdown: '',
        original_risk_notice: '',
        is_listed: true,
        has_content_override: false,
        override: null,
        specs: [
          {
            spec_id: 'm1',
            spec_name: '月卡',
            main_price: 20,
            cost_price: 12,
            default_sell_price: 18,
            custom_price: null,
            effective_sell_price: 18,
            estimated_profit: 6,
          },
          {
            spec_id: 'y1',
            spec_name: '年卡',
            main_price: 200,
            cost_price: 120,
            default_sell_price: 180,
            custom_price: null,
            effective_sell_price: 180,
            estimated_profit: 60,
          },
        ],
      },
    ];
    const drafts1 = reconcilePricingDrafts({}, lastServer, forceSync, itemsA);
    expect(drafts1).toEqual({ '1:m1': '18', '1:y1': '180' });

    const itemsAfterSkuDrop: AgentPricingProductRow[] = [{ ...itemsA[0], specs: [itemsA[0].specs[0]] }];
    const drafts2 = reconcilePricingDrafts(
      { ...drafts1, '1:m1': '19.9' },
      lastServer,
      forceSync,
      itemsAfterSkuDrop
    );
    expect(drafts2).toEqual({ '1:m1': '19.9' });
    expect(lastServer['1:y1']).toBeUndefined();

    const selected = new Set(['1:m1', '1:y1']);
    const pruned = pruneStaleSetKeys(selected, new Set(['1:m1']));
    expect(Array.from(pruned)).toEqual(['1:m1']);
    expect(pruneStaleSetKeys(pruned, new Set(['1:m1']))).toBe(pruned);

    // 4.2 filterAgentPricingProducts 空查询快路径零新数组分配，SKU 子串查询精准裁剪规格
    expect(filterAgentPricingProducts(itemsA, '   ', 'all')).toBe(itemsA);
    const skuMatched = filterAgentPricingProducts(itemsA, '年卡', 'all');
    expect(skuMatched).toHaveLength(1);
    expect(skuMatched[0].specs.map((s) => s.spec_id)).toEqual(['y1']);

    // 4.3 resolveClampedServerPage：加载中保持页码不跳变，末页数据清空后自动回退至有效末页
    expect(
      resolveClampedServerPage({ page: 3, totalPages: 1, hasResolvedData: false, isLoading: true })
    ).toBe(3);
    expect(
      resolveClampedServerPage({ page: 2, totalPages: 1, hasResolvedData: true, isLoading: false })
    ).toBe(1);
    expect(
      resolveClampedServerPage({ page: 1, totalPages: 0, hasResolvedData: true, isLoading: false })
    ).toBe(1);

    // 4.4 AdminMembersTab：管理员行不渲染“调账”按钮（与后端 RBAC 403 对齐），普通会员正常渲染“调账”按钮
    const qc = new QueryClient();
    const membersKey = queryKeys.adminMembers({
      q: undefined,
      role: 'all',
      status: 'all',
      page: 1,
    });
    qc.setQueryData(membersKey, {
      items: [
        {
          id: 1,
          email: 'root@example.test',
          display_name: 'RootAdmin',
          role: 'admin',
          status: 'active',
          status_note: '',
          site_agent_id: 0,
          site_slug: null,
          site_brand: null,
          agent_id: null,
          agent_slug: null,
          agent_brand: null,
          agent_status: null,
          balance: 0,
          promo_balance: 0,
          total_recharged: 0,
          order_count: 0,
          total_spent: 0,
          created_at: '2026-12-12 00:00:00',
        },
      ],
      total: 1,
      page: 1,
      page_size: 20,
      summary: { total_users: 1, agent_users: 0, normal_users: 0, total_balance: 0, total_promo_balance: 0 },
    });
    const adminOnlyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, null, createElement(AdminMembersTab, { showToast: () => undefined }))
      )
    );
    expect(adminOnlyHtml).toContain('RootAdmin');
    expect(adminOnlyHtml).not.toContain('调账');

    qc.setQueryData(membersKey, {
      items: [
        {
          id: 2,
          email: 'buyer@example.test',
          display_name: 'NormalBuyer',
          role: 'user',
          status: 'active',
          status_note: '',
          site_agent_id: 0,
          site_slug: null,
          site_brand: null,
          agent_id: null,
          agent_slug: null,
          agent_brand: null,
          agent_status: null,
          balance: 50,
          promo_balance: 0,
          total_recharged: 50,
          order_count: 1,
          total_spent: 10,
          created_at: '2026-12-12 00:00:00',
        },
      ],
      total: 1,
      page: 1,
      page_size: 20,
      summary: { total_users: 1, agent_users: 0, normal_users: 1, total_balance: 50, total_promo_balance: 0 },
    });
    const userOnlyHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(I18nProvider, null, createElement(AdminMembersTab, { showToast: () => undefined }))
      )
    );
    expect(userOnlyHtml).toContain('NormalBuyer');
    expect(userOnlyHtml).toContain('调账');
  });
});
