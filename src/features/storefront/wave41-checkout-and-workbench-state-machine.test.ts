import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentPricingProductRow } from '../../api/agent.api';
import { shouldRetireCheckoutProofOnCashierClose } from '../../components/AsyncCashierModal';
import { adminCoreZhCN } from '../../i18n/namespaces/admin-core/zh-CN';
import { commerceZhCN } from '../../i18n/namespaces/commerce/zh-CN';
import { mailZhCN } from '../../i18n/namespaces/mail/zh-CN';
import { riskControlZhCN } from '../../i18n/namespaces/risk-control/zh-CN';
import { saasZhCN } from '../../i18n/namespaces/saas/zh-CN';
import { storefrontZhCN } from '../../i18n/namespaces/storefront/zh-CN';
import type { BootstrapPayload, OrderRecord, PaymentIntentInfo, Product, UserProfile } from '../../types';
import { AdminOrdersTable } from '../admin/AdminOrdersTable';
import { shouldClearCompletedManualTarget } from '../admin/admin-order-status';
import { validateCandidateAgentSlug } from '../agent/AgentTierPayModal';
import { reconcilePricingDrafts, stageForceSyncKeys } from '../agent/pricing/agent-pricing-helpers';

const createOrderMock = vi.fn();
const recoverCheckoutMock = vi.fn();
const validateCouponMock = vi.fn();
const checkoutPreviewMock = vi.fn();
const restockSubscribeMock = vi.fn();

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
  useRestockSubscribeMutation: () => ({ mutateAsync: restockSubscribeMock, isPending: false }),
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
    return {
      ...react,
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
        if (!dirty && pendingEffects.length === 0) break;
      }
      return latestResult;
    };

    return {
      mount(props: TProps) {
        latestProps = props;
        return flush();
      },
      rerender(props: TProps) {
        latestProps = props;
        return flush();
      },
      flush,
      current: () => latestResult,
    };
  };
}

const baseBootstrap = {
  tenant: {
    isSubAgent: false,
    agentId: null,
    slug: null,
    brandName: 'AcctHub',
    brandTagline: 'Digital Seats',
    themeAccent: '#C65A3A',
    markupPercent: 0,
    supportTelegram: '',
    supportWechat: '',
    footerNotice: '',
  },
  settings: {},
  groups: [],
  categories: [],
  announcements: [],
  payment_methods: [
    { id: 'epay', name: 'Epay', description: 'Alipay / WeChat', badge: '', enabled: 1 },
    { id: 'balance', name: 'Balance', description: 'Wallet', badge: '', enabled: 1 },
  ],
} as unknown as BootstrapPayload;

function makeProduct(id: number, overrides: Partial<Product> = {}): Product {
  return {
    id,
    category_id: 1,
    slug: `prod-${id}`,
    title: `Product ${id}`,
    title_en: `Product ${id}`,
    subtitle: 'Sub',
    subtitle_en: 'Sub',
    icon_key: 'sparkles',
    accent_color: '#D97757',
    delivery_type: 'auto',
    warranty_type: 'none',
    stock_mode: 'cards',
    price: 50,
    base_price: 50,
    original_price: 60,
    wholesale_price: 45,
    available_stock: 10,
    stock_label: 'In stock',
    seat_total: 0,
    seat_used: 0,
    summary_markdown: '',
    allow_card_selection: true,
    card_select_fee: 8,
    group_buy: { enabled: true, size: 2, price: 35, hours: 24 },
    specs: [
      { id: 's1', name: 'Month', base_price: 50, price: 50, original_price: 60 },
      { id: 's2', name: 'Year', base_price: 120, price: 120, original_price: 150 },
    ],
    spec_stock: { s1: 6, s2: 8 },
    faq: [],
    custom_fields: [],
    detail_markdown: '',
    risk_notice: '',
    tags: [],
    is_featured: true,
    is_active: true,
    sort_order: 0,
    sales_count: 1,
    tier_pricing: [],
    ...overrides,
  };
}

function makeUser(id: number, email: string): UserProfile {
  return {
    id,
    email,
    display_name: email.split('@')[0],
    role: 'user',
    balance: 200,
    promo_balance: 30,
    total_recharged: 200,
    referral_code: 'REF41',
    agent: null,
    agent_tier: null,
  };
}

describe('Wave 41：前端结账动态能力自愈、跨会话/跨规格并发世代隔离与工作台高频调价/发货状态机回归', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    createOrderMock.mockReset();
    recoverCheckoutMock.mockReset();
    validateCouponMock.mockReset();
    checkoutPreviewMock.mockReset();
    restockSubscribeMock.mockReset();
  });

  it('1. 商品后台重拉关闭拼团或自选靓号卡时，自动回退常规模式、剥离幽灵选号费并解锁多件购买', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    const user = makeUser(41, 'w41-buyer@example.com');
    let currentProduct = makeProduct(410);

    const runner = createRunner((prod: Product) =>
      useProductCheckout({
        product: prod,
        bootstrap: baseBootstrap,
        user,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    const h0 = runner.mount(currentProduct);
    h0.selectGroupBuyMode('join', 'GB-410');
    let h1 = runner.flush();
    expect(h1.groupBuyMode).toBe('join');
    expect(h1.maxBuyQty).toBe(1);
    expect(h1.unitPrice).toBe(35);

    validateCouponMock.mockResolvedValueOnce({
      ok: true,
      coupon: { code: 'GB5', name: 'GB Off', discount_type: 'fixed', discount_value: 5, min_order_amount: 0 },
      discount_amount: 5,
      final_amount: 30,
    });
    h1.setCouponInput('GB5');
    h1 = runner.flush();
    await h1.handleApplyCoupon();
    h1 = runner.flush();
    expect(h1.appliedCoupon?.code).toBe('GB5');

    // 后台关闭拼团能力并重拉商品 -> 自动回退 regular、清空团号与旧拼团优惠券、解锁 maxBuyQty = 6
    currentProduct = { ...currentProduct, group_buy: { enabled: false, size: 2, price: 35, hours: 24 } };
    const h2 = runner.rerender(currentProduct);
    expect(h2.groupBuyMode).toBe('regular');
    expect(h2.groupBuyCode).toBe('');
    expect(h2.appliedCoupon).toBeNull();
    expect(h2.unitPrice).toBe(50);
    expect(h2.maxBuyQty).toBe(6);

    // 选中自选靓号卡（选号费 8 元）后后台关闭 allow_card_selection -> 自动剥离选号费并解锁购买件数
    h2.selectCard(88, 8);
    let h3 = runner.flush();
    expect(h3.selectedCardId).toBe(88);
    expect(h3.cardSelectFee).toBe(8);
    expect(h3.totalAmount).toBe(58);
    expect(h3.maxBuyQty).toBe(1);

    currentProduct = { ...currentProduct, allow_card_selection: false };
    h3 = runner.rerender(currentProduct);
    expect(h3.selectedCardId).toBeNull();
    expect(h3.cardSelectFee).toBe(0);
    expect(h3.totalAmount).toBe(50);
    expect(h3.maxBuyQty).toBe(6);

    createOrderMock.mockResolvedValueOnce({
      order: {
        order_no: 'AH-W41-CLEAN',
        public_order_no: 'AHQ-W41-CLEAN',
        status: 'delivered',
        contact_email: user.email,
      },
    });
    await h3.handleCheckout();
    expect(createOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: 410,
        group_buy_mode: undefined,
        group_buy_code: undefined,
        selected_card_id: undefined,
      })
    );
  });

  it('2. 结账与到货订阅慢请求在途切换商品或规格时，立即解锁新上下文且旧请求收尾零越界撕裂', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    let resolveOrderA!: (res: unknown) => void;
    let resolveOrderB!: (res: unknown) => void;
    createOrderMock
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveOrderA = r;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveOrderB = r;
          })
      );

    const onDelivered = vi.fn();
    const prodA = makeProduct(411);
    const prodB = makeProduct(412);
    const user = makeUser(42, 'w41-race@example.com');

    const runner = createRunner((prod: Product) =>
      useProductCheckout({
        product: prod,
        bootstrap: baseBootstrap,
        user,
        onDelivered,
        onRequirePayment: vi.fn(),
      })
    );

    const hA = runner.mount(prodA);
    const pendingOrderA = hA.handleCheckout();
    expect(runner.flush().submitting).toBe(true);

    // 商品 A 请求仍在途，用户切至商品 B -> submitting 立即归零，商品 B 可立即发起下单
    const hB = runner.rerender(prodB);
    expect(hB.submitting).toBe(false);

    const pendingOrderB = hB.handleCheckout();
    expect(runner.flush().submitting).toBe(true);

    // 商品 A 慢请求此时才返回 -> 其 finally 不得把商品 B 正在进行中的 submitting 误置为 false
    resolveOrderA({
      order: {
        order_no: 'AH-411',
        public_order_no: 'AHQ-411',
        status: 'delivered',
        contact_email: user.email,
      },
    });
    await pendingOrderA;
    expect(runner.flush().submitting).toBe(true);
    expect(onDelivered).not.toHaveBeenCalled();

    // 商品 B 正常完成 -> 触发商品 B 交付并正常释放 submitting
    resolveOrderB({
      order: {
        order_no: 'AH-412',
        public_order_no: 'AHQ-412',
        status: 'delivered',
        contact_email: user.email,
      },
    });
    await pendingOrderB;
    expect(runner.flush().submitting).toBe(false);
    expect(onDelivered).toHaveBeenCalledTimes(1);
    expect(onDelivered).toHaveBeenCalledWith(expect.objectContaining({ order_no: 'AH-412' }), undefined);

    // 缺货到货通知订阅：同帧双击防重入 + 切换规格后旧规格响应零污染
    let resolveRestockS1!: (v: { ok: boolean; message: string }) => void;
    restockSubscribeMock.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveRestockS1 = r;
        })
    );
    const cur = runner.current();
    const pSub1 = cur.handleRestockSubscribe();
    const pSub2 = cur.handleRestockSubscribe();
    expect(restockSubscribeMock).toHaveBeenCalledTimes(1);
    expect(runner.flush().restockLoading).toBe(true);

    // 在途切换至规格 s2 -> restockLoading 立即释放，s1 迟到响应不写入 s2 的 restockDoneMsg
    runner.current().setSelectedSpecId('s2');
    expect(runner.flush().restockLoading).toBe(false);

    resolveRestockS1({ ok: true, message: 'Subscribed s1' });
    await Promise.all([pSub1, pSub2]);
    const afterStaleRestock = runner.flush();
    expect(afterStaleRestock.restockDoneMsg).toBe('');
  });

  it('3. 收银台已付款履约失败态关闭凭据退役矩阵对称 + 分站调价预登记防重拉卡死与回滚保护', () => {
    const basePaidOrderIntent: PaymentIntentInfo = {
      intent_no: 'PAY-W41-1',
      biz_type: 'order',
      provider: 'epay',
      currency: 'CNY',
      amount_cny: 50,
      pay_amount: 50,
      pay_url: '',
      qr_content: '',
      status: 'paid',
      fulfill_status: 'failed',
      expires_at: '2026-12-13T12:00:00Z',
    };

    // order 为 null 或仍处于过渡态但支付单 fulfill_status === 'failed' 时，关闭收银台必须退役陈旧 CheckoutProof
    expect(shouldRetireCheckoutProofOnCashierClose(basePaidOrderIntent, null)).toBe(true);
    expect(
      shouldRetireCheckoutProofOnCashierClose(basePaidOrderIntent, { status: 'paid' } as OrderRecord)
    ).toBe(true);
    expect(
      shouldRetireCheckoutProofOnCashierClose({ ...basePaidOrderIntent, fulfill_status: 'processing' }, {
        status: 'upstream_pending',
      } as OrderRecord)
    ).toBe(false);
    expect(
      shouldRetireCheckoutProofOnCashierClose({ ...basePaidOrderIntent, biz_type: 'wallet_recharge' }, null)
    ).toBe(false);

    // stageForceSyncKeys + reconcilePricingDrafts：模拟 onSuccess 在 mutateAsync 返回前提前触发重拉
    const lastServer: Record<string, string> = {};
    const forceSync = new Set<string>();
    const serverV1: AgentPricingProductRow[] = [
      {
        product_id: 9,
        title: 'Claude Pro',
        original_title: 'Claude Pro',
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
            spec_name: 'Month',
            main_price: 25,
            cost_price: 15,
            default_sell_price: 20,
            custom_price: 22,
            effective_sell_price: 22,
            estimated_profit: 7,
          },
        ],
      },
    ];
    const d0 = reconcilePricingDrafts({}, lastServer, forceSync, serverV1);
    expect(d0).toEqual({ '9:m1': '22' });

    // 用户手填脏草稿 '28.9'，随后点击恢复默认价（服务端回到 20）：预登记确保 onSuccess 提前重拉也能立即覆盖脏草稿
    const dirtyDrafts = { '9:m1': '28.9' };
    const stagedOk = stageForceSyncKeys(forceSync, ['9:m1']);
    const serverReset: AgentPricingProductRow[] = [
      {
        ...serverV1[0],
        specs: [{ ...serverV1[0].specs[0], custom_price: null, effective_sell_price: 20 }],
      },
    ];
    const dAfterReset = reconcilePricingDrafts(dirtyDrafts, lastServer, forceSync, serverReset);
    expect(dAfterReset).toEqual({ '9:m1': '20' });
    expect(forceSync.has('9:m1')).toBe(false);
    stagedOk.rollback();

    // 若请求失败触发 rollback()，则后续后台轮询不会误覆盖用户本地未保存草稿
    const userEdit2 = { '9:m1': '26.5' };
    const stagedFail = stageForceSyncKeys(forceSync, ['9:m1']);
    stagedFail.rollback();
    expect(forceSync.has('9:m1')).toBe(false);
    const dPreserved = reconcilePricingDrafts(userEdit2, lastServer, forceSync, serverReset);
    expect(dPreserved).toEqual({ '9:m1': '26.5' });
  });

  it('4. 代理入驻域名前缀 RFC-1123 校验 + 总控订单人工发货在途防串单与表格动作锁渲染', () => {
    const msgs = { minErr: 'MIN_ERR', formatErr: 'FMT_ERR' };
    expect(validateCandidateAgentSlug('   ', msgs)).toEqual({ state: 'empty' });
    expect(validateCandidateAgentSlug('ab', msgs)).toEqual({ state: 'invalid', reason: 'MIN_ERR' });
    expect(validateCandidateAgentSlug('-vip', msgs)).toEqual({ state: 'invalid', reason: 'FMT_ERR' });
    expect(validateCandidateAgentSlug('vip-', msgs)).toEqual({ state: 'invalid', reason: 'FMT_ERR' });
    expect(validateCandidateAgentSlug('vip--shop', msgs)).toEqual({ state: 'invalid', reason: 'FMT_ERR' });
    expect(validateCandidateAgentSlug('  VIP-Shop88 ', msgs)).toEqual({
      state: 'valid',
      slug: 'vip-shop88',
    });

    // 慢发货请求完成时仅清理匹配的目标单号，不会误清切换后的新单号
    expect(shouldClearCompletedManualTarget('AH-100', 'AH-100')).toBe(true);
    expect(shouldClearCompletedManualTarget('AH-200', 'AH-100')).toBe(false);
    expect(shouldClearCompletedManualTarget(null, 'AH-100')).toBe(false);

    // AdminOrdersTable 在 submittingDelivery = true 时必须禁用行级「人工发货」按钮
    const html = renderToStaticMarkup(
      createElement(AdminOrdersTable, {
        orders: [
          {
            id: 1,
            order_no: 'AH-W41-PAID',
            public_order_no: 'AHQ-W41-PAID',
            product_id: 10,
            product_title: 'Manual VIP',
            spec_name: 'Default',
            quantity: 1,
            total_amount: 39,
            contact_email: 'buyer@example.com',
            commission_amount: 0,
            channel: 'direct',
            tenant_slug: null,
            payment_method: 'epay',
            status: 'paid',
            created_at: '2026-12-13 01:00:00',
          },
        ],
        isSuperAdmin: true,
        submittingDelivery: true,
        resendingOrderNo: null,
        refundLoadingOrderNo: null,
        dicts: {
          ac: adminCoreZhCN,
          cm: commerceZhCN,
          mt: mailZhCN,
          rf: riskControlZhCN,
          ss: saasZhCN,
        },
        onOpenDetail: vi.fn(),
        onOpenManualDelivery: vi.fn(),
        onJumpToUpstreams: vi.fn(),
        onResendEmail: vi.fn(),
        onOpenRefund: vi.fn(),
      })
    );
    expect(html).toContain('AHQ-W41-PAID');
    expect(html).toContain(`disabled="" class="acct-btn">${mailZhCN.manualDeliveryLabel}</button>`);
  });
});
