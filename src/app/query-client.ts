import { QueryClient } from '@tanstack/react-query';

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        retry: 1,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: 0,
      },
    },
  });
}

/** 外层会话级 QueryClient（承载 bootstrap / storefront / me / help） */
export const queryClient = createQueryClient();

export function getSessionQueryClient(): QueryClient {
  return queryClient;
}

/**
 * 供 PrivateSession 内部 Mutation 联动刷新外层 sessionClient 缓存：
 * - me: 刷新当前登录态用户信息与余额
 * - catalog: 刷新商品列表与单品详情库存/价格
 * - bootstrap: 刷新站点初始化配置、公告与支付方式
 */
export async function invalidateOuterStorefrontQueries(
  opts: { me?: boolean; catalog?: boolean; bootstrap?: boolean; help?: boolean } = {
    me: true,
    catalog: true,
    bootstrap: true,
    help: false,
  }
): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  if (opts.me) {
    tasks.push(queryClient.invalidateQueries({ queryKey: ['auth', 'me'] }));
  }
  if (opts.catalog) {
    tasks.push(queryClient.invalidateQueries({ queryKey: ['storefront', 'products'] }));
    tasks.push(queryClient.invalidateQueries({ queryKey: ['storefront', 'product'] }));
  }
  if (opts.bootstrap) {
    tasks.push(queryClient.invalidateQueries({ queryKey: ['storefront', 'bootstrap'] }));
  }
  if (opts.help) {
    tasks.push(queryClient.invalidateQueries({ queryKey: ['storefront', 'help'] }));
  }
  await Promise.all(tasks);
}
