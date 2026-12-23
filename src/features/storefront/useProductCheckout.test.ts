import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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

function makeFlashProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 99,
    category_id: 1,
    slug: 'flash-tier-item',
    title: 'Flash Tier Item',
    title_en: 'Flash Tier Item',
    subtitle: '',
    subtitle_en: '',
    icon_key: 'sparkles',
    accent_color: '#D97757',
    price: 80,
    base_price: 100,
    original_price: 100,
    wholesale_price: 90,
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
    specs: [
      {
        id: 'default',
        name: 'Standard',
        base_price: 100,
        price: 80,
        original_price: 100,
      },
    ],
    tier_pricing: [
      { min_qty: 2, discount_rate: 0.9 },
      { min_qty: 5, discount_rate: 0.7 },
    ],
    flash_sale: {
      enabled: true,
      status: 'active',
      price: 80,
      limit: 100,
      sold: 10,
      remaining: 90,
      start_at: '2026-01-01T00:00:00Z',
      end_at: '2099-01-01T00:00:00Z',
    },
    delivery_type: 'auto',
    warranty_type: 'none',
    is_featured: false,
    is_active: true,
    sort_order: 0,
    sales_count: 0,
    ...overrides,
  };
}

function makeUser(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: 7,
    email: 'member@example.com',
    display_name: 'Member',
    role: 'user',
    balance: 500,
    promo_balance: 0,
    ...overrides,
  };
}

const mainBootstrap: BootstrapPayload = {
  settings: { brand_name: 'AcctHub' },
  tenant: {
    isSubAgent: false,
    agentId: null,
    slug: null,
    brandName: null,
    brandTagline: null,
    markupPercent: 0,
    commissionRate: 0,
  },
  groups: [],
  counts: { featured: 0, all: 0 },
  announcements: [],
  payment_methods: [
    { id: 'demo_instant', name: 'Demo', description: '', enabled: 1 },
    { id: 'epay', name: 'Epay', description: '', enabled: 1 },
  ],
};

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() {
      return store.size;
    },
  } satisfies Storage;
}

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

/**
 * 确定性 React Hooks 生命周期调度器：在 Node 环境下真实运行 useState / useRef / useMemo / useEffect
 * 并循环执行副作用触发的状态重渲染直到收敛，以验证断点恢复与参数变更状态机。
 */
function installReactHookHarness() {
  const states: unknown[] = [];
  const refs: Array<{ current: unknown }> = [];
  const memos: Array<{ value: unknown; deps: readonly unknown[] | undefined }> = [];
  const effects: Array<{
    deps: readonly unknown[] | undefined;
    cleanup: (() => void) | undefined;
  }> = [];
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

  vi.doMock('react', async (load) => {
    const actual = await load<typeof import('react')>();
    return {
      ...actual,
      useState: <S>(initial: S | (() => S)) => {
        const idx = stateIdx++;
        if (!(idx in states)) {
          states[idx] = typeof initial === 'function' ? (initial as () => S)() : initial;
        }
        const setState = (action: S | ((prev: S) => S)) => {
          const prevVal = states[idx] as S;
          const nextVal = typeof action === 'function' ? (action as (prev: S) => S)(prevVal) : action;
          if (!Object.is(prevVal, nextVal)) {
            states[idx] = nextVal;
            dirty = true;
          }
        };
        return [states[idx] as S, setState] as const;
      },
      useRef: <T>(initial: T) => {
        const idx = refIdx++;
        if (!(idx in refs)) {
          refs[idx] = { current: initial };
        }
        return refs[idx] as { current: T };
      },
      useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
        const idx = memoIdx++;
        const prev = memos[idx];
        if (!prev || depsChanged(prev.deps, deps)) {
          const value = factory();
          memos[idx] = { value, deps };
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

describe('useProductCheckout 秒杀阶梯价对齐与幂等 proof 清理', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
    createOrderMock.mockReset();
    recoverCheckoutMock.mockReset();
    validateCouponMock.mockReset();
    checkoutPreviewMock.mockReset();
  });

  it('秒杀活跃期多件阶梯价不出现双重折上折，与后端 Math.min(原价阶梯, 秒杀价) 一致', async () => {
    const qtyOverride = { value: 2 };
    vi.doMock('react', async (load) => {
      const react = await load<typeof import('react')>();
      return {
        ...react,
        useState: (initial: unknown) => {
          // minBuyQty 初始为 1 时，替换为测试用例目标购买数量
          if (initial === 1) return react.useState(qtyOverride.value);
          return react.useState(initial);
        },
      };
    });

    const { useProductCheckout } = await import('./useProductCheckout');
    let captured: ReturnType<typeof useProductCheckout> | null = null;
    function Probe({ qty }: { qty: number }) {
      qtyOverride.value = qty;
      captured = useProductCheckout({
        product: makeFlashProduct(),
        bootstrap: mainBootstrap,
        user: null,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      });
      return null;
    }

    // 买 2 件：原价 100 * 0.9 = 90 vs 秒杀价 80 -> 应取 80（而非错误二次折上折 80 * 0.9 = 72）
    renderToStaticMarkup(createElement(Probe, { qty: 2 }));
    expect(captured).not.toBeNull();
    expect((captured as unknown as ReturnType<typeof useProductCheckout>).unitPrice).toBe(80);
    expect((captured as unknown as ReturnType<typeof useProductCheckout>).totalAmount).toBe(160);

    // 买 5 件：原价 100 * 0.7 = 70 vs 秒杀价 80 -> 应取更优的 70
    renderToStaticMarkup(createElement(Probe, { qty: 5 }));
    expect((captured as unknown as ReturnType<typeof useProductCheckout>).unitPrice).toBe(70);
    expect((captured as unknown as ReturnType<typeof useProductCheckout>).totalAmount).toBe(350);
  });

  it('createOrder 返回 HTTP 4xx 时清除 sessionStorage 幂等凭据，5xx 时保留以支持恢复', async () => {
    const memStorage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', memStorage);

    const { ApiRequestError, getCurrentHostScope } = await import('../../api/http');
    const { useProductCheckout } = await import('./useProductCheckout');
    let hook: ReturnType<typeof useProductCheckout> | null = null;
    function Probe() {
      hook = useProductCheckout({
        product: makeFlashProduct(),
        bootstrap: mainBootstrap,
        user: null,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      });
      return null;
    }

    renderToStaticMarkup(createElement(Probe));
    const currentHook = hook as unknown as ReturnType<typeof useProductCheckout>;
    const proofKey = `accthub.checkout.${getCurrentHostScope()}.guest.99`;

    // 场景 1：HTTP 400 校验拒绝 -> 调用前已落盘 proof，400 失败后必须清除 proof
    let proofWrittenBeforeReject = false;
    createOrderMock.mockImplementationOnce(async () => {
      proofWrittenBeforeReject = memStorage.getItem(proofKey) !== null;
      throw new ApiRequestError('库存或参数无效', 400);
    });
    await currentHook.handleCheckout();
    expect(createOrderMock).toHaveBeenCalledTimes(1);
    expect(proofWrittenBeforeReject).toBe(true);
    expect(memStorage.getItem(proofKey)).toBeNull();

    // 场景 2：HTTP 503 服务超时 -> 保留 proof 供恢复结账
    createOrderMock.mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503));
    await currentHook.handleCheckout();
    expect(createOrderMock).toHaveBeenCalledTimes(2);
    expect(memStorage.getItem(proofKey)).not.toBeNull();
  });

  it('bootstrap 与 userEmail 异步初始化时不误删预置待恢复 proof，用户显式改支付方式才清空', async () => {
    const memStorage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', memStorage);
    const createRunner = installReactHookHarness();

    const { getCurrentHostScope } = await import('../../api/http');
    const { useProductCheckout } = await import('./useProductCheckout');
    const proofKey = `accthub.checkout.${getCurrentHostScope()}.7.99`;
    const savedProof = JSON.stringify({
      idempotency_key: 'ord_recover_async_1',
      checkout_secret: 'a'.repeat(64),
    });
    memStorage.setItem(proofKey, savedProof);

    const runner = createRunner((props: { bootstrap: BootstrapPayload | null; user: UserProfile | null }) =>
      useProductCheckout({
        product: makeFlashProduct({ flash_sale: undefined, price: 100 }),
        bootstrap: props.bootstrap,
        user: props.user,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    // 挂载阶段：bootstrap 尚未返回且 user.email 尚未就绪
    const mounted = runner.mount({
      bootstrap: null,
      user: makeUser({ id: 7, email: '' }),
    });
    expect(mounted.canRecover).toBe(true);
    expect(memStorage.getItem(proofKey)).toBe(savedProof);

    // 异步就绪：bootstrap 仅返回 epay（强制从初始占位切到 epay）且 user.email 异步回填
    const hydrated = runner.rerender({
      bootstrap: {
        ...mainBootstrap,
        payment_methods: [
          { id: 'epay', name: 'Epay', description: '', enabled: 1 },
          { id: 'alipay', name: 'Alipay', description: '', enabled: 1 },
        ],
      },
      user: makeUser({ id: 7, email: 'buyer@example.com' }),
    });
    expect(hydrated.paymentMethod).toBe('epay');
    expect(hydrated.contactEmail).toBe('buyer@example.com');
    expect(hydrated.canRecover).toBe(true);
    expect(memStorage.getItem(proofKey)).toBe(savedProof);

    // 只有用户显式切换支付方式时，才清空旧的待恢复 proof
    hydrated.setPaymentMethod('alipay');
    const afterUserSwitch = runner.flush();
    expect(afterUserSwitch.paymentMethod).toBe('alipay');
    expect(afterUserSwitch.canRecover).toBe(false);
    expect(memStorage.getItem(proofKey)).toBeNull();
  });

  it('5xx 失败保留 proof 后，变更 usePromoBalance / contactEmail / queryPassword / customInputs 立即清空 proof', async () => {
    const scenarios: Array<{
      name: string;
      mutate: (
        hook: ReturnType<Awaited<typeof import('./useProductCheckout')>['useProductCheckout']>
      ) => void;
    }> = [
      { name: 'usePromoBalance', mutate: (h) => h.setUsePromoBalance(true) },
      { name: 'contactEmail', mutate: (h) => h.setContactEmail('updated@example.com') },
      { name: 'queryPassword', mutate: (h) => h.setQueryPassword('secret999') },
      { name: 'customInputs', mutate: (h) => h.setCustomInputs({ account: 'u_001' }) },
    ];

    for (const scenario of scenarios) {
      vi.resetModules();
      createOrderMock.mockReset();
      const memStorage = createMemoryStorage();
      vi.stubGlobal('sessionStorage', memStorage);
      const createRunner = installReactHookHarness();

      const { ApiRequestError, getCurrentHostScope } = await import('../../api/http');
      const { useProductCheckout } = await import('./useProductCheckout');
      const proofKey = `accthub.checkout.${getCurrentHostScope()}.8.99`;

      const runner = createRunner(() =>
        useProductCheckout({
          product: makeFlashProduct(),
          bootstrap: mainBootstrap,
          user: makeUser({ id: 8, email: 'user@example.com', promo_balance: 25 }),
          onDelivered: vi.fn(),
          onRequirePayment: vi.fn(),
        })
      );

      const hook = runner.mount(undefined);
      createOrderMock.mockRejectedValueOnce(new ApiRequestError('Service unavailable', 503));
      await hook.handleCheckout();
      const after5xx = runner.flush();
      expect(after5xx.canRecover, `${scenario.name} 在 5xx 后应保留 canRecover`).toBe(true);
      expect(memStorage.getItem(proofKey), `${scenario.name} 在 5xx 后应保留 proof`).not.toBeNull();

      scenario.mutate(after5xx);
      const afterChange = runner.flush();
      expect(afterChange.canRecover, `${scenario.name} 变更后应重置 canRecover`).toBe(false);
      expect(memStorage.getItem(proofKey), `${scenario.name} 变更后应清空 proof`).toBeNull();
    }
  });

  it('多规格商品 member_price 按与后端 resolveFlashSaleSpecUnitPrice 一致的比例缩放计算', async () => {
    const createRunner = installReactHookHarness();
    const { resolveFlashSaleSpecUnitPrice } = await import('@shared/domain/commerce-modes');
    const { useProductCheckout } = await import('./useProductCheckout');

    const multiSpecProduct = makeFlashProduct({
      price: 100,
      base_price: 100,
      original_price: null,
      member_price: 80,
      flash_sale: undefined,
      tier_pricing: [],
      specs: [
        { id: 'std', name: 'Standard', base_price: 100, price: 100 },
        { id: 'pro', name: 'Pro', base_price: 200, price: 200 },
      ],
    });

    const runner = createRunner((props: { product: Product; user: UserProfile | null }) =>
      useProductCheckout({
        product: props.product,
        bootstrap: mainBootstrap,
        user: props.user,
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    const stdHook = runner.mount({ product: multiSpecProduct, user: makeUser() });
    expect(stdHook.unitPrice).toBe(80);
    expect(stdHook.totalAmount).toBe(80);

    // 切换高价规格 pro：前端单价应按比例缩放为 160（而非错误直取 80）
    stdHook.setSelectedSpecId('pro');
    const proHook = runner.flush();
    const expectedProMemberUnit = resolveFlashSaleSpecUnitPrice({
      baseProductPrice: multiSpecProduct.base_price,
      specRetailPrice: 200,
      flashSalePrice: 80,
      specsCount: multiSpecProduct.specs.length,
    });
    expect(expectedProMemberUnit).toBe(160);
    expect(proHook.unitPrice).toBe(160);
    expect(proHook.totalAmount).toBe(160);

    // 叠加秒杀活跃期（秒杀 90 -> pro 展示价 180，原始零售价 200）与会员价 80 时，不发生二次折上折
    const flashMemberProduct = makeFlashProduct({
      price: 90,
      base_price: 100,
      original_price: 100,
      member_price: 80,
      tier_pricing: [],
      flash_sale: {
        enabled: true,
        status: 'active',
        price: 90,
        limit: 100,
        sold: 10,
        remaining: 90,
        start_at: '2026-01-01T00:00:00Z',
        end_at: '2099-01-01T00:00:00Z',
      },
      specs: [
        { id: 'std', name: 'Standard', base_price: 100, price: 90, original_price: 100 },
        { id: 'pro', name: 'Pro', base_price: 200, price: 180, original_price: 200 },
      ],
    });
    const flashProHook = runner.rerender({ product: flashMemberProduct, user: makeUser() });
    expect(flashProHook.unitPrice).toBe(160);
    expect(flashProHook.totalAmount).toBe(160);
  });

  it('T5B 同实例不带 key 切换 productId (99 -> 100) 时按新商品重置状态并保留目标商品待恢复 proof', async () => {
    const memStorage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', memStorage);
    const createRunner = installReactHookHarness();

    const { ApiRequestError, getCurrentHostScope } = await import('../../api/http');
    const { useProductCheckout } = await import('./useProductCheckout');
    const hostScope = getCurrentHostScope();
    const proofKey100 = `accthub.checkout.${hostScope}.7.100`;
    const savedProof100 = JSON.stringify({
      idempotency_key: 'ord_recover_100',
      checkout_secret: 'b'.repeat(64),
    });
    memStorage.setItem(proofKey100, savedProof100);

    const product99 = makeFlashProduct({
      id: 99,
      min_quantity: 1,
      specs: [
        { id: 'std', name: 'Standard', base_price: 100, price: 100 },
        { id: 'pro', name: 'Pro', base_price: 200, price: 200 },
      ],
      flash_sale: undefined,
    });
    const product100 = makeFlashProduct({
      id: 100,
      min_quantity: 2,
      specs: [{ id: 'basic', name: 'Basic', base_price: 50, price: 50 }],
      flash_sale: undefined,
    });

    const runner = createRunner((props: { product: Product }) =>
      useProductCheckout({
        product: props.product,
        bootstrap: mainBootstrap,
        user: makeUser({ id: 7, promo_balance: 30 }),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    const hook99 = runner.mount({ product: product99 });
    hook99.setSelectedSpecId('pro');
    hook99.setQuantity(4);
    hook99.setQueryPassword('old-pwd-99');
    hook99.setUsePromoBalance(true);
    hook99.setCustomInputs({ note: 'legacy-99' });
    hook99.setCouponInput('SAVE99');
    const prepared99 = runner.flush();

    validateCouponMock.mockResolvedValueOnce({
      coupon: { code: 'SAVE99', name: '99折券' },
      discount_amount: 10,
    });
    await prepared99.handleApplyCoupon();
    createOrderMock.mockRejectedValueOnce(new ApiRequestError('商品 99 提交错误', 400));
    await prepared99.handleCheckout();
    const dirty99 = runner.flush();

    expect(dirty99.selectedSpecId).toBe('pro');
    expect(dirty99.quantity).toBe(4);
    expect(dirty99.queryPassword).toBe('old-pwd-99');
    expect(dirty99.usePromoBalance).toBe(true);
    expect(dirty99.customInputs).toEqual({ note: 'legacy-99' });
    expect(dirty99.appliedCoupon?.code).toBe('SAVE99');
    expect(dirty99.submitError).toBe('商品 99 提交错误');

    // 同实例直接切换为商品 100（spec 从 pro 自适应为 basic，min_quantity 自适应为 2）
    const switched100 = runner.rerender({ product: product100 });
    expect(switched100.canRecover).toBe(true);
    expect(memStorage.getItem(proofKey100)).toBe(savedProof100);
    expect(switched100.selectedSpecId).toBe('basic');
    expect(switched100.quantity).toBe(2);
    expect(switched100.queryPassword).toBe('');
    expect(switched100.usePromoBalance).toBe(false);
    expect(switched100.customInputs).toEqual({});
    expect(switched100.appliedCoupon).toBeNull();
    expect(switched100.submitError).toBe('');

    // 切换稳定后，用户在商品 100 上主动修改参数仍会正确清除商品 100 的 proof
    switched100.setQueryPassword('new-pwd-100');
    const modified100 = runner.flush();
    expect(modified100.canRecover).toBe(false);
    expect(memStorage.getItem(proofKey100)).toBeNull();
  });

  it('分站含划线价多规格在秒杀期优先采用 pre_flash_price 算会员价，且采用底价保护后的规格 member_price', async () => {
    const createRunner = installReactHookHarness();
    const { useProductCheckout } = await import('./useProductCheckout');

    const subsiteBootstrap: BootstrapPayload = {
      ...mainBootstrap,
      tenant: {
        ...mainBootstrap.tenant,
        isSubAgent: true,
        agentId: 2,
        slug: 'beta',
        markupPercent: 20,
      },
    };

    const subsiteFlashProduct = makeFlashProduct({
      id: 201,
      base_price: 100,
      price: 108,
      pre_flash_price: 120,
      original_price: 108,
      member_price: 85,
      flash_sale: {
        enabled: true,
        status: 'active',
        price: 90,
        limit: 20,
        sold: 0,
        remaining: 20,
        start_at: '2026-01-01T00:00:00Z',
        end_at: '2099-01-01T00:00:00Z',
      },
      specs: [
        {
          id: 'std',
          name: 'Std',
          base_price: 100,
          price: 108,
          pre_flash_price: 120,
          original_price: 180,
          member_price: 102,
        },
        {
          id: 'pro',
          name: 'Pro',
          base_price: 200,
          price: 216,
          pre_flash_price: 240,
          original_price: 360,
          member_price: 204,
        },
      ],
    });

    const runner = createRunner((props: { product: Product }) =>
      useProductCheckout({
        product: props.product,
        bootstrap: subsiteBootstrap,
        user: makeUser(),
        initialSpecId: 'pro',
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    const flashProHook = runner.mount({ product: subsiteFlashProduct });
    // pre_flash_price = 240（不误读 original_price 360），会员折算单价 = 204 < 秒杀价 216
    expect(flashProHook.unitPrice).toBe(204);
    expect(flashProHook.totalAmount).toBe(204);

    // 场景 2：分站后端已按拿货底价钳位规格级 member_price（例如 170），前端显示价必须严格等于 170
    const clampedProduct = makeFlashProduct({
      id: 202,
      base_price: 100,
      price: 120,
      original_price: null,
      flash_sale: undefined,
      member_price: 85,
      specs: [
        { id: 'std', name: 'Std', base_price: 100, price: 120, member_price: 85 },
        { id: 'pro', name: 'Pro', base_price: 200, price: 240, member_price: 170 },
      ],
    });
    const clampedHook = runner.rerender({ product: clampedProduct });
    expect(clampedHook.unitPrice).toBe(170);
    expect(clampedHook.totalAmount).toBe(170);
  });

  it('分站多规格与无规格秒杀底价钳位下，Hook 展示价与服务端实收一致', async () => {
    const createRunner = installReactHookHarness();
    const { useProductCheckout } = await import('./useProductCheckout');

    const subsiteBootstrap: BootstrapPayload = {
      ...mainBootstrap,
      tenant: {
        ...mainBootstrap.tenant,
        isSubAgent: true,
        agentId: 3,
        slug: 'gamma',
        markupPercent: 50,
      },
    };

    // 多规格秒杀底价钳位（pro 零售 300，秒杀钳位后 170）
    const multiFlashProduct = makeFlashProduct({
      id: 301,
      base_price: 100,
      price: 100,
      pre_flash_price: 150,
      original_price: 100,
      tier_pricing: [],
      flash_sale: {
        enabled: true,
        status: 'active',
        price: 40,
        limit: 20,
        sold: 0,
        remaining: 20,
        start_at: '2026-01-01T00:00:00Z',
        end_at: '2099-01-01T00:00:00Z',
      },
      specs: [
        { id: 'std', name: 'Std', base_price: 100, price: 85, pre_flash_price: 150, original_price: 150 },
        { id: 'pro', name: 'Pro', base_price: 200, price: 170, pre_flash_price: 300, original_price: 300 },
      ],
    });

    const multiRunner = createRunner((props: { product: Product }) =>
      useProductCheckout({
        product: props.product,
        bootstrap: subsiteBootstrap,
        user: makeUser(),
        initialSpecId: 'pro',
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );
    const multiHook = multiRunner.mount({ product: multiFlashProduct });
    expect(multiHook.unitPrice).toBe(170);
    expect(multiHook.totalAmount).toBe(170);

    // 无规格秒杀底价钳位（base_price=100, 零售 150, 秒杀钳位后 85）
    const noSpecFlashProduct = makeFlashProduct({
      id: 302,
      base_price: 100,
      price: 85,
      pre_flash_price: 150,
      original_price: 150,
      specs: [],
      tier_pricing: [],
      flash_sale: {
        enabled: true,
        status: 'active',
        price: 50,
        limit: 20,
        sold: 0,
        remaining: 20,
        start_at: '2026-01-01T00:00:00Z',
        end_at: '2099-01-01T00:00:00Z',
      },
    });
    const noSpecHook = multiRunner.rerender({ product: noSpecFlashProduct });
    expect(noSpecHook.unitPrice).toBe(85);
    expect(noSpecHook.totalAmount).toBe(85);
  });

  it('分站优惠券与推广金接入服务端试算（含防抖与签名一致性校验）', async () => {
    vi.useFakeTimers();
    const createRunner = installReactHookHarness();
    const { ApiRequestError } = await import('../../api/http');
    const { useProductCheckout } = await import('./useProductCheckout');

    const subsiteBootstrap: BootstrapPayload = {
      ...mainBootstrap,
      tenant: {
        ...mainBootstrap.tenant,
        isSubAgent: true,
        agentId: 4,
        slug: 'delta',
        markupPercent: 50,
      },
    };

    // 1. 接近底价拒绝用券（传入 product_id/spec_id/quantity，服务端 400 后展示保持 85）
    const floorProduct = makeFlashProduct({
      id: 401,
      base_price: 100,
      price: 150,
      member_price: 70,
      flash_sale: undefined,
      tier_pricing: [],
      specs: [{ id: 'std', name: 'Std', base_price: 100, price: 150, member_price: 85 }],
    });

    const runner34a = createRunner(() =>
      useProductCheckout({
        product: floorProduct,
        bootstrap: subsiteBootstrap,
        user: makeUser({ id: 10, promo_balance: 0 }),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );
    const hook34a = runner34a.mount(undefined);
    hook34a.setCouponInput('SUB30');
    const ready34a = runner34a.flush();
    validateCouponMock.mockRejectedValueOnce(
      new ApiRequestError('当前商品已接近拿货底价，无法叠加该分站优惠券', 400)
    );
    await ready34a.handleApplyCoupon();
    const afterReject34a = runner34a.flush();
    expect(validateCouponMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'SUB30',
        product_id: 401,
        spec_id: 'std',
        quantity: 1,
      })
    );
    expect(afterReject34a.appliedCoupon).toBeNull();
    expect(afterReject34a.couponError).toContain('拿货底价');
    expect(afterReject34a.totalAmount).toBe(85);

    // 2. 毛利 20 叠加立减 30 券 -> 预检与试算均截断为 discount=20, total=85
    const margin20Product = makeFlashProduct({
      id: 402,
      base_price: 100,
      price: 150,
      member_price: 105,
      flash_sale: undefined,
      tier_pricing: [],
      specs: [{ id: 'std', name: 'Std', base_price: 100, price: 150, member_price: 105 }],
    });
    const runner34b = createRunner(() =>
      useProductCheckout({
        product: margin20Product,
        bootstrap: subsiteBootstrap,
        user: makeUser({ id: 11, promo_balance: 0 }),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );
    const hook34b = runner34b.mount(undefined);
    hook34b.setCouponInput('SUB30');
    const ready34b = runner34b.flush();
    validateCouponMock.mockResolvedValueOnce({
      ok: true,
      coupon: {
        code: 'SUB30',
        name: '分站立减 30',
        discount_type: 'fixed',
        discount_value: 30,
        min_order_amount: 50,
      },
      discount_amount: 20,
      final_amount: 85,
    });
    checkoutPreviewMock.mockResolvedValueOnce({
      unit_price: 105,
      subtotal: 105,
      coupon_discount: 20,
      coupon_valid: true,
      promo_used_amount: 0,
      total_amount: 85,
    });
    await ready34b.handleApplyCoupon();
    const applied34b = runner34b.flush();
    expect(applied34b.appliedCoupon?.discount_amount).toBe(20);
    expect(applied34b.totalAmount).toBe(85);
    await vi.advanceTimersByTimeAsync(150);
    const synced34b = runner34b.flush();
    expect(checkoutPreviewMock).toHaveBeenCalledWith(
      expect.objectContaining({ product_id: 402, spec_id: 'std', quantity: 1, coupon_code: 'SUB30' })
    );
    expect(synced34b.totalAmount).toBe(85);

    // 3. 超毛利推广金（零售 150, 底价 85, promo_balance=100 -> 试算 promo=65, total=85），并验证签名一致性防乱序覆盖
    const promoProduct = makeFlashProduct({
      id: 403,
      base_price: 100,
      price: 150,
      flash_sale: undefined,
      tier_pricing: [],
      specs: [{ id: 'std', name: 'Std', base_price: 100, price: 150 }],
    });
    const runner37 = createRunner(() =>
      useProductCheckout({
        product: promoProduct,
        bootstrap: subsiteBootstrap,
        user: makeUser({ id: 12, promo_balance: 100 }),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );
    const hook37 = runner37.mount(undefined);
    hook37.setUsePromoBalance(true);
    runner37.flush();

    checkoutPreviewMock.mockResolvedValueOnce({
      unit_price: 150,
      subtotal: 150,
      coupon_discount: 0,
      coupon_valid: false,
      promo_used_amount: 65,
      total_amount: 85,
    });
    await vi.advanceTimersByTimeAsync(150);
    const synced37 = runner37.flush();
    expect(synced37.promoUsedPreview).toBe(65);
    expect(synced37.totalAmount).toBe(85);

    // 验证签名一致性：若旧请求在用户取消勾选 usePromoBalance 后才返回，不得覆盖最新状态
    let resolveStale!: (v: {
      unit_price: number;
      subtotal: number;
      coupon_discount: number;
      coupon_valid: boolean;
      promo_used_amount: number;
      total_amount: number;
    }) => void;
    checkoutPreviewMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve;
        })
    );
    synced37.setQuantity(2);
    runner37.flush();
    await vi.advanceTimersByTimeAsync(150);
    runner37.current().setUsePromoBalance(false);
    runner37.flush();
    resolveStale({
      unit_price: 150,
      subtotal: 300,
      coupon_discount: 0,
      coupon_valid: false,
      promo_used_amount: 100,
      total_amount: 200,
    });
    await Promise.resolve();
    const afterCancelPromo = runner37.flush();
    expect(afterCancelPromo.promoUsedPreview).toBe(0);
    expect(afterCancelPromo.totalAmount).toBe(300);
  });

  it('分站拼团 (start/join) 勾选推广金与服务端 85 一致，且 selectGroupBuyMode 切换模式同步清理 appliedCoupon', async () => {
    vi.useFakeTimers();
    const createRunner = installReactHookHarness();
    const { useProductCheckout } = await import('./useProductCheckout');

    const subsiteBootstrap: BootstrapPayload = {
      ...mainBootstrap,
      tenant: {
        ...mainBootstrap.tenant,
        isSubAgent: true,
        agentId: 5,
        slug: 'epsilon',
        markupPercent: 50,
      },
    };

    const gbProduct = makeFlashProduct({
      id: 501,
      base_price: 100,
      price: 150,
      flash_sale: undefined,
      tier_pricing: [],
      group_buy: {
        enabled: true,
        size: 2,
        price: 100,
        hours: 24,
      },
      specs: [{ id: 'std', name: 'Std', base_price: 100, price: 150 }],
    });

    const runner = createRunner(() =>
      useProductCheckout({
        product: gbProduct,
        bootstrap: subsiteBootstrap,
        user: makeUser({ id: 15, promo_balance: 100 }),
        onDelivered: vi.fn(),
        onRequirePayment: vi.fn(),
      })
    );

    // 1. 普通模式先应用优惠券 SUB80（毛利 65），随后切换至 start 拼团模式 -> 必须同步清理 appliedCoupon 与 couponError
    const hook = runner.mount(undefined);
    hook.setCouponInput('SUB80');
    const ready = runner.flush();
    validateCouponMock.mockResolvedValueOnce({
      ok: true,
      coupon: {
        code: 'SUB80',
        name: '立减 80',
        discount_type: 'fixed',
        discount_value: 80,
        min_order_amount: 0,
      },
      discount_amount: 65,
      final_amount: 85,
    });
    await ready.handleApplyCoupon();
    const afterCoupon = runner.flush();
    expect(afterCoupon.appliedCoupon?.code).toBe('SUB80');

    afterCoupon.selectGroupBuyMode('start');
    const afterSwitchStart = runner.flush();
    expect(afterSwitchStart.groupBuyMode).toBe('start');
    expect(afterSwitchStart.appliedCoupon).toBeNull();
    expect(afterSwitchStart.couponError).toBe('');

    // 2. 分站拼团 start 勾选推广金（100）-> 调用 /checkout/preview 透传 group_buy_mode='start'，展示 85（而非本地全额抵扣 0）
    afterSwitchStart.setUsePromoBalance(true);
    runner.flush();
    checkoutPreviewMock.mockResolvedValueOnce({
      unit_price: 100,
      subtotal: 100,
      coupon_discount: 0,
      coupon_valid: false,
      promo_used_amount: 15,
      total_amount: 85,
    });
    await vi.advanceTimersByTimeAsync(150);
    const afterGbPromo = runner.flush();
    expect(checkoutPreviewMock).toHaveBeenCalledWith(
      expect.objectContaining({
        product_id: 501,
        spec_id: 'std',
        quantity: 1,
        use_promo_balance: true,
        group_buy_mode: 'start',
      })
    );
    expect(afterGbPromo.unitPrice).toBe(100);
    expect(afterGbPromo.promoUsedPreview).toBe(15);
    expect(afterGbPromo.totalAmount).toBe(85);

    // 3. 切换至 join 模式（带团号 GBSUB85）同样透传 group_buy_mode='join' 与 group_buy_code='GBSUB85'，且再切团号/常规时清理优惠券
    afterGbPromo.selectGroupBuyMode('join', 'GBSUB85');
    const afterJoin = runner.flush();
    expect(afterJoin.groupBuyMode).toBe('join');
    expect(afterJoin.groupBuyCode).toBe('GBSUB85');
    checkoutPreviewMock.mockResolvedValueOnce({
      unit_price: 100,
      subtotal: 100,
      coupon_discount: 0,
      coupon_valid: false,
      promo_used_amount: 15,
      total_amount: 85,
    });
    await vi.advanceTimersByTimeAsync(150);
    const syncedJoin = runner.flush();
    expect(checkoutPreviewMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        product_id: 501,
        use_promo_balance: true,
        group_buy_mode: 'join',
        group_buy_code: 'GBSUB85',
      })
    );
    expect(syncedJoin.totalAmount).toBe(85);

    // 4. 在 join 模式下先应用券，再切回 regular 模式 -> appliedCoupon 与 couponError 必须同步清空
    syncedJoin.setCouponInput('SUB10');
    const readyJoinCoupon = runner.flush();
    validateCouponMock.mockResolvedValueOnce({
      ok: true,
      coupon: {
        code: 'SUB10',
        name: '立减 10',
        discount_type: 'fixed',
        discount_value: 10,
        min_order_amount: 0,
      },
      discount_amount: 10,
      final_amount: 90,
    });
    checkoutPreviewMock.mockResolvedValueOnce({
      unit_price: 100,
      subtotal: 100,
      coupon_discount: 10,
      coupon_valid: true,
      promo_used_amount: 5,
      total_amount: 85,
    });
    await readyJoinCoupon.handleApplyCoupon();
    const afterJoinCoupon = runner.flush();
    expect(afterJoinCoupon.appliedCoupon?.code).toBe('SUB10');
    afterJoinCoupon.selectGroupBuyMode('regular');
    const backToRegular = runner.flush();
    expect(backToRegular.groupBuyMode).toBe('regular');
    expect(backToRegular.appliedCoupon).toBeNull();
    expect(backToRegular.couponError).toBe('');
  });
});
