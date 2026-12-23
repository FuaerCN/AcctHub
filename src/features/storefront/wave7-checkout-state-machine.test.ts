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

function makeProduct(id: number): Product {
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
    stock_mode: 'manual_stock',
    seat_total: 0,
    seat_used: 0,
    summary_markdown: '',
    detail_markdown: '',
    risk_notice: '',
    faq: [],
    custom_fields: [],
    tags: [],
    specs: [{ id: 'default', name: 'Standard', base_price: 50, price: 50, original_price: 50 }],
    tier_pricing: [{ min_qty: 2, discount_rate: 0.9 }],
    delivery_type: 'auto',
    warranty_type: 'none',
    is_featured: false,
    is_active: true,
    sort_order: 0,
    sales_count: 0,
  };
}

const baseBootstrap = {
  tenant: { isSubAgent: false, agentId: null },
  payment_methods: [
    { id: 'alipay', name: 'Alipay', description: '', enabled: true, is_tenant_own: false, fee_rate_pct: 0 },
    { id: 'balance', name: 'Balance', description: '', enabled: true, is_tenant_own: false, fee_rate_pct: 0 },
  ],
  tenant_payment_methods: [],
} as unknown as BootstrapPayload;

function makeUser(balance: number): UserProfile {
  return {
    id: 7,
    email: 'buyer@example.com',
    display_name: 'Buyer',
    role: 'user',
    balance,
    total_recharged: 0,
    promo_balance: 0,
    agent: null,
    agent_tier: null,
  } as unknown as UserProfile;
}

describe('Wave 7 前端结账状态机并发竞态与引用稳定性回归', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    createOrderMock.mockReset();
    recoverCheckoutMock.mockReset();
    validateCouponMock.mockReset();
    checkoutPreviewMock.mockReset();
  });

  it('1. 优惠券异步验券返回前变更数量时，过期验券响应绝不复活污染当前状态', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    let resolveCoupon!: (v: { coupon: { code: string; name: string }; discount_amount: number }) => void;
    validateCouponMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCoupon = resolve;
        })
    );

    const runner = createRunner(({ product }: { product: Product }) =>
      useProductCheckout({
        product,
        bootstrap: baseBootstrap,
        user: makeUser(100),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    runner.mount({ product: makeProduct(99) });
    runner.current().setCouponInput('SAVE20');
    runner.flush();

    const applyPromise = runner.current().handleApplyCoupon();
    runner.flush();
    expect(runner.current().validatingCoupon).toBe(true);

    // 验券请求在途时修改购买数量，应使在途验券请求立即失效
    runner.current().setQuantity(3);
    runner.flush();
    expect(runner.current().validatingCoupon).toBe(false);

    resolveCoupon({ coupon: { code: 'SAVE20', name: '立减20' }, discount_amount: 20 });
    await applyPromise;
    runner.flush();

    expect(runner.current().appliedCoupon).toBeNull();
    expect(runner.current().validatingCoupon).toBe(false);
  });

  it('2. 结账提交在途切换商品后，旧商品 4xx 失败只清理旧商品凭据且不污染新商品状态', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const [
      { ApiRequestError, getCurrentHostScope },
      { createFreshCheckoutProof, readCheckoutProof, saveCheckoutProof },
      { useProductCheckout },
    ] = await Promise.all([
      import('../../api/http'),
      import('./checkout-proof'),
      import('./useProductCheckout'),
    ]);

    let rejectOrder!: (err: Error) => void;
    createOrderMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOrder = reject;
        })
    );

    const productA = makeProduct(99);
    const productB = makeProduct(100);
    const keyA = `accthub.checkout.${getCurrentHostScope()}.7.99`;
    const keyB = `accthub.checkout.${getCurrentHostScope()}.7.100`;
    const proofB = createFreshCheckoutProof();
    saveCheckoutProof(keyB, proofB);

    const runner = createRunner(({ product }: { product: Product }) =>
      useProductCheckout({
        product,
        bootstrap: baseBootstrap,
        user: makeUser(100),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    runner.mount({ product: productA });
    runner.current().setPaymentMethod('alipay');
    runner.flush();

    const checkoutPromise = runner.current().handleCheckout();
    runner.flush();
    expect(readCheckoutProof(keyA)).not.toBeNull();

    // 在途切换至商品 B
    runner.rerender({ product: productB });
    expect(runner.current().canRecover).toBe(true);

    // 旧商品 A 返回 400
    rejectOrder(new ApiRequestError('库存不足', 400));
    await checkoutPromise;
    runner.flush();

    // 商品 A 凭据已清理，商品 B 凭据与错误状态丝毫不受污染
    expect(readCheckoutProof(keyA)).toBeNull();
    expect(readCheckoutProof(keyB)).toEqual(proofB);
    expect(runner.current().canRecover).toBe(true);
    expect(runner.current().submitError).toBe('');
  });

  it('3. 余额变化不触发 availablePayments 与 bulkDisplayTiers 引用抖动', async () => {
    installMemorySessionStorage();
    const createRunner = createStatefulReactMock();
    const { useProductCheckout } = await import('./useProductCheckout');

    const product = makeProduct(99);
    const runner = createRunner(({ user }: { user: UserProfile }) =>
      useProductCheckout({
        product,
        bootstrap: baseBootstrap,
        user,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    runner.mount({ user: makeUser(100) });
    const paymentsRef1 = runner.current().availablePayments;
    const tiersRef1 = runner.current().bulkDisplayTiers;

    runner.rerender({ user: makeUser(250) });

    expect(runner.current().availablePayments).toBe(paymentsRef1);
    expect(runner.current().bulkDisplayTiers).toBe(tiersRef1);
  });
});
