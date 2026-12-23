import { type BrowserContext, test as base, expect, type Page } from '@playwright/test';

export { expect } from '@playwright/test';

export type ConsoleErrorPattern = string | RegExp;

export interface IsolatedContextOptions {
  /** 仅用于已知的负向测试/故障注入场景，放行精确匹配的 console.error */
  expectedConsoleErrorPatterns?: ConsoleErrorPattern[];
}

function matchesConsoleErrorPattern(
  text: string,
  patterns: ConsoleErrorPattern[] | ConsoleErrorPattern
): boolean {
  const list = Array.isArray(patterns) ? patterns : [patterns];
  return list.some((pattern) => (typeof pattern === 'string' ? text.includes(pattern) : pattern.test(text)));
}

/** 拦截外部 Google Fonts 请求并返回空 CSS 响应，避免受限网络下 window.onload 30s 超时且无 ERR_FAILED 报错 */
export async function installOfflineFontStub(context: BrowserContext): Promise<void> {
  await context.route(/^https:\/\/fonts\.(googleapis|gstatic)\.com\//, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/css; charset=utf-8',
      body: '/* e2e-offline-font-stub */',
    });
  });
}

let isolatedContextSeq = 0;

function nextTestClientIp(): string {
  isolatedContextSeq += 1;
  const third = Math.floor(isolatedContextSeq / 250) % 250;
  const fourth = (isolatedContextSeq % 250) + 1;
  return `10.200.${third}.${fourth}`;
}

/** 为独立创建的 BrowserContext（如 browser.newContext）挂载离线字体 stub、独立限流 IP 与全局零报错监听 */
export async function prepareIsolatedContext(
  context: BrowserContext,
  options: IsolatedContextOptions = {}
): Promise<() => void> {
  await installOfflineFontStub(context);

  const clientIp = nextTestClientIp();
  await context.route(
    /^https?:\/\/(?:127\.0\.0\.1|localhost|[a-z0-9-]+\.localhost)(?::\d+)?\/api\//,
    async (route) => {
      const reqHeaders = route.request().headers();
      if (reqHeaders['cf-connecting-ip'] || reqHeaders['x-forwarded-for']) {
        await route.fallback();
        return;
      }
      await route.fallback({
        headers: {
          ...reqHeaders,
          'cf-connecting-ip': clientIp,
          'x-forwarded-for': clientIp,
        },
      });
    }
  );

  const patterns = options.expectedConsoleErrorPatterns ?? [];
  const unexpectedConsoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const attachedPages = new WeakSet<Page>();

  const attachListeners = (page: Page) => {
    if (attachedPages.has(page)) return;
    attachedPages.add(page);
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      const text = msg.text();
      if (matchesConsoleErrorPattern(text, patterns)) return;
      const loc = msg.location()?.url;
      unexpectedConsoleErrors.push(loc ? `${text} (${loc})` : text);
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.stack || err.message || String(err));
    });
  };

  for (const existingPage of context.pages()) {
    attachListeners(existingPage);
  }
  context.on('page', attachListeners);

  return () => {
    expect(unexpectedConsoleErrors, '存在未预期的浏览器 console.error').toEqual([]);
    expect(pageErrors, '存在未捕获的页面 pageerror').toEqual([]);
  };
}

export const test = base.extend<{
  expectedConsoleErrorPatterns: ConsoleErrorPattern[];
  _cleanBrowser: undefined;
}>({
  baseURL: async ({ browserName: _browserName }, use) => {
    const origin = process.env.ACCTHUB_E2E_ORIGIN;
    if (!origin) throw new Error('浏览器测试 Worker 未启动');
    await use(origin);
  },
  expectedConsoleErrorPatterns: [[], { option: true }],
  _cleanBrowser: [
    async ({ context, expectedConsoleErrorPatterns }, use) => {
      const assertClean = await prepareIsolatedContext(context, {
        expectedConsoleErrorPatterns,
      });
      await use(undefined);
      assertClean();
    },
    { auto: true },
  ],
});

export function seededSession(role: 'admin' | 'agent') {
  const token = process.env[role === 'admin' ? 'ACCTHUB_E2E_ADMIN_TOKEN' : 'ACCTHUB_E2E_AGENT_TOKEN'];
  if (!token) throw new Error(`浏览器测试缺少 ${role} 会话`);
  return token;
}

export function tenantOrigin(slug: string) {
  const base = process.env.ACCTHUB_E2E_ORIGIN;
  if (!base) throw new Error('浏览器测试 Worker 未启动');
  const url = new URL(base);
  return `${url.protocol}//${slug}.localhost${url.port ? `:${url.port}` : ''}`;
}

export async function dismissStoreWelcome(page: Page) {
  const dismiss = page.getByRole('button', { name: '我知道了，开始浏览', exact: true });
  await expect(dismiss).toBeVisible();
  await dismiss.click();
}
