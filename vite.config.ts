import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { cloudflare } from '@cloudflare/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** 规范化非沙盒发布构建的运行时环境变量：保留合法 APP_ENV 与非密自定义变量，剔除本地开发敏感变量并强制关闭沙盒。 */
export function normalizeReleaseWorkerVars(vars: Record<string, string> | undefined): Record<string, string> {
  const nextVars: Record<string, string> = { ...(vars ?? {}) };
  delete nextVars.ADMIN_SECRET;
  delete nextVars.JWT_SECRET;
  delete nextVars.PUBLIC_DEMO_MODE;
  const appEnv = nextVars.APP_ENV;
  nextVars.APP_ENV = appEnv === 'production' || appEnv === 'staging' ? appEnv : 'production';
  nextVars.SANDBOX_MODE = 'false';
  return nextVars;
}

/** 生成 Worker 优先路由，并在非沙盒发布构建中规范化运行时环境变量。 */
function prepareWorkerBuildConfig(sandbox: boolean): Plugin {
  return {
    name: 'accthub-prod-edge-seo',
    apply: 'build',
    closeBundle() {
      const targetPath = join(process.cwd(), 'dist', 'accthub', 'wrangler.json');
      if (!existsSync(targetPath)) return;
      const raw = JSON.parse(readFileSync(targetPath, 'utf8')) as {
        assets?: { run_worker_first?: string[] | boolean; binding?: string };
        vars?: Record<string, string>;
      };
      if (raw.assets) {
        raw.assets.binding = 'ASSETS';
        raw.assets.run_worker_first = ['/api/*', '/', '/item/*', '/orders', '/help', '/agent'];
      }
      if (!sandbox) {
        raw.vars = normalizeReleaseWorkerVars(raw.vars);
      }
      writeFileSync(targetPath, JSON.stringify(raw));
    },
  };
}

const STOREFRONT_I18N_NAMESPACES = new Set(['storefront', 'common-modals', 'extensions', 'ui-kit']);
const CHECKOUT_I18N_NAMESPACES = new Set(['commerce', 'risk-control']);
const ACCOUNT_I18N_NAMESPACES = new Set(['account', 'totp', 'oauth', 'mail']);
const AGENT_I18N_NAMESPACES = new Set(['agent', 'agent-pricing', 'saas']);
const ADMIN_CORE_I18N_NAMESPACES = new Set(['admin-core', 'admin-agents']);
const ADMIN_CATALOG_I18N_NAMESPACES = new Set(['admin-catalog', 'admin-product-editor']);
const ADMIN_UPSTREAM_I18N_NAMESPACES = new Set(['admin-upstream', 'admin-upstream-drawer']);

/**
 * 将非默认语种（zh-TW / en / ja / ko）的语言包按「业务子域 × 语种」划分为 9 组按需分片（36 个分片，单包均控制在 37 kB 以内）：
 * - 默认 zh-CN 首屏保持 0 字节多语种开销；
 * - 非 zh-CN 用户访问目录首页仅拉取单个 i18n-storefront-<lang> 分片，进入详情结账、会员中心、分站后台或管理子抽屉时按需并发预热对应子分片。
 */
const ROOT_I18N_LOCALE_RE = /\/src\/i18n\/locales\/(zh-TW|en|ja|ko)\.ts$/;
const NS_I18N_LOCALE_RE = /\/src\/i18n\/namespaces\/([^/]+)\/(zh-TW|en|ja|ko)\.ts$/;

function resolveI18nLocaleShard(normalizedId: string): string | undefined {
  const rootMatch = ROOT_I18N_LOCALE_RE.exec(normalizedId);
  if (rootMatch) {
    return `i18n-storefront-${rootMatch[1]}`;
  }
  const nsMatch = NS_I18N_LOCALE_RE.exec(normalizedId);
  if (!nsMatch) return undefined;
  const [, ns, lang] = nsMatch;
  if (STOREFRONT_I18N_NAMESPACES.has(ns)) return `i18n-storefront-${lang}`;
  if (CHECKOUT_I18N_NAMESPACES.has(ns)) return `i18n-checkout-${lang}`;
  if (ACCOUNT_I18N_NAMESPACES.has(ns)) return `i18n-account-${lang}`;
  if (AGENT_I18N_NAMESPACES.has(ns)) return `i18n-agent-${lang}`;
  if (ns === 'docs') return `i18n-docs-${lang}`;
  if (ADMIN_CORE_I18N_NAMESPACES.has(ns)) return `i18n-admin-core-${lang}`;
  if (ADMIN_CATALOG_I18N_NAMESPACES.has(ns)) return `i18n-admin-catalog-${lang}`;
  if (ADMIN_UPSTREAM_I18N_NAMESPACES.has(ns)) return `i18n-admin-upstream-${lang}`;
  return `i18n-admin-ops-${lang}`;
}

function resolveClientVendorChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, '/');
  if (!normalized.includes('node_modules')) {
    return resolveI18nLocaleShard(normalized);
  }
  if (
    normalized.includes('/react/') ||
    normalized.includes('/react-dom/') ||
    normalized.includes('/react-router') ||
    normalized.includes('/scheduler/')
  ) {
    return 'vendor-react';
  }
  if (normalized.includes('/@tanstack/')) {
    return 'vendor-query';
  }
  if (normalized.includes('/zod/')) {
    return 'vendor-zod';
  }
  return undefined;
}

export default defineConfig(({ command, mode, isPreview }) => ({
  define: { __ACCTHUB_SANDBOX__: (command === 'serve' && !isPreview) || mode === 'sandbox' },
  // 源码映射会保留已裁掉的沙盒源码，不能进入发布包。
  build: { sourcemap: false },
  plugins: [react(), tailwindcss(), cloudflare(), prepareWorkerBuildConfig(mode === 'sandbox')],
  resolve: {
    alias: {
      '@shared': fileURLToPath(new URL('./shared', import.meta.url)),
      '@web': fileURLToPath(new URL('./src', import.meta.url)),
      '@worker': fileURLToPath(new URL('./worker', import.meta.url)),
    },
  },
  environments: {
    client: {
      build: {
        rollupOptions: {
          output: {
            manualChunks: resolveClientVendorChunk,
          },
        },
      },
    },
  },
  server: {
    port: 5173,
    strictPort: false,
  },
}));
