import { afterEach, describe, expect, it, vi } from 'vitest';
import { storefrontZhCN } from '../../i18n/namespaces/storefront/zh-CN';
import type { BootstrapPayload, Product, UserProfile } from '../../types';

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

function makeProduct(id = 88): Product {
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
    delivery_type: 'auto',
    warranty_type: 'none',
    allow_card_selection: true,
    card_select_fee: 5,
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

function makeUser(id: number, email: string, promoBalance = 15): UserProfile {
  return {
    id,
    email,
    display_name: `User-${id}`,
    role: 'user',
    balance: 200,
    total_recharged: 200,
    promo_balance: promoBalance,
    agent: null,
    agent_tier: null,
  } as unknown as UserProfile;
}

describe('Wave 24 结账表单会话切换防泄漏、陈旧券错误清理与双击并发忙碌保护', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    createOrderMock.mockReset();
    recoverCheckoutMock.mockReset();
    validateCouponMock.mockReset();
    checkoutPreviewMock.mockReset();
  });

  it('1. 已登录账号退出或切换账号时清空前序邮箱与推广金勾选，游客手填自定义邮箱在登录后保留', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    const product = makeProduct();
    const alice = makeUser(11, 'alice@example.com');
    const bob = makeUser(22, 'bob@example.com');

    const runner = createRunner(({ user }: { user: UserProfile | null }) =>
      useProductCheckout({
        product,
        bootstrap: baseBootstrap,
        user,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    runner.mount({ user: alice });
    expect(runner.current().contactEmail).toBe('alice@example.com');
    expect(runner.current().restockEmail).toBe('alice@example.com');
    runner.current().setUsePromoBalance(true);
    runner.flush();
    expect(runner.current().usePromoBalance).toBe(true);

    // Alice 退出登录 -> 立即擦除邮箱与推广消费金勾选，避免共享浏览器串号发卡
    runner.rerender({ user: null });
    expect(runner.current().contactEmail).toBe('');
    expect(runner.current().restockEmail).toBe('');
    expect(runner.current().usePromoBalance).toBe(false);

    // Bob 登录 -> 自动带入 Bob 的邮箱
    runner.rerender({ user: bob });
    expect(runner.current().contactEmail).toBe('bob@example.com');
    expect(runner.current().restockEmail).toBe('bob@example.com');

    // Bob 直接无缝切换回 Alice -> 自动平滑切换为 Alice 的邮箱
    runner.rerender({ user: alice });
    expect(runner.current().contactEmail).toBe('alice@example.com');

    // 游客态手动输入独立收货邮箱后再登录 -> 保留游客手填邮箱不覆盖
    runner.rerender({ user: null });
    runner.current().setContactEmail('custom-delivery@company.org');
    runner.flush();
    runner.rerender({ user: bob });
    expect(runner.current().contactEmail).toBe('custom-delivery@company.org');
  });

  it('2. 优惠券门槛报错或生效后切换规格、数量或自选卡密时，自动清空陈旧 couponError 与已选券', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    validateCouponMock.mockRejectedValueOnce(new Error('订单未满 ¥100 不可使用该优惠券'));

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
    runner.current().setCouponInput('VIP100');
    runner.flush();
    await runner.current().handleApplyCoupon();
    runner.flush();
    expect(runner.current().couponError).toBe('订单未满 ¥100 不可使用该优惠券');

    // 调整购买数量后立即清除陈旧错误横幅
    runner.current().setQuantity(3);
    runner.flush();
    expect(runner.current().couponError).toBe('');

    // 重新验券成功后切换自选卡密 ID，也会自动重置已应用优惠券与报错
    validateCouponMock.mockResolvedValueOnce({
      coupon: { code: 'VIP100', name: '满100减20' },
      discount_amount: 20,
    });
    await runner.current().handleApplyCoupon();
    runner.flush();
    expect(runner.current().appliedCoupon?.code).toBe('VIP100');

    runner.current().selectCard(501, 5);
    runner.flush();
    expect(runner.current().selectedCardId).toBe(501);
    expect(runner.current().appliedCoupon).toBeNull();
    expect(runner.current().couponError).toBe('');
  });

  it('3. handleCheckout 在请求在途时二次并发点击返回 busy，主请求完成后返回 settled', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    let resolveOrder!: (v: unknown) => void;
    createOrderMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOrder = resolve;
        })
    );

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
    runner.current().setPaymentMethod('epay');
    runner.flush();

    const firstAttempt = runner.current().handleCheckout();
    const duplicateAttempt = await runner.current().handleCheckout();
    expect(duplicateAttempt).toBe('busy');
    expect(createOrderMock).toHaveBeenCalledTimes(1);

    resolveOrder({
      order: {
        order_no: 'AH-1',
        public_order_no: 'AHQ-1',
        status: 'delivered',
        contact_email: 'alice@example.com',
      },
      balance: 150,
    });
    expect(await firstAttempt).toBe('settled');
  });
});
