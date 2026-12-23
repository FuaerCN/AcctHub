import { execFile, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { auditReleasePaymentBuild } from '../../scripts/release-payment-boundary.mjs';
import { normalizeReleaseWorkerVars } from '../../vite.config';
import { app } from '../../worker/index';
import { createTestD1Database } from '../integration/helpers/test-d1';

const execFileAsync = promisify(execFile);

const root = process.cwd();
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('发布链、工程脚本与架构守卫回归测试', () => {
  it('vite.config normalizeReleaseWorkerVars 保留合法 staging/production 与非密变量，剔除开发密钥', () => {
    const stagingVars = normalizeReleaseWorkerVars({
      APP_ENV: 'staging',
      SANDBOX_MODE: 'true',
      ADMIN_SECRET: 'dev-admin',
      JWT_SECRET: 'dev-jwt',
      PUBLIC_DEMO_MODE: 'true',
      TURNSTILE_SITE_KEY: '0x4AAAAAAA',
      TURNSTILE_HOSTNAMES: 'staging.example.com',
      MAIN_HOSTNAMES: 'staging.example.com',
      ALLOWED_ORIGINS: 'https://staging.example.com',
    });
    expect(stagingVars).toEqual({
      APP_ENV: 'staging',
      SANDBOX_MODE: 'false',
      TURNSTILE_SITE_KEY: '0x4AAAAAAA',
      TURNSTILE_HOSTNAMES: 'staging.example.com',
      MAIN_HOSTNAMES: 'staging.example.com',
      ALLOWED_ORIGINS: 'https://staging.example.com',
    });

    const prodFallback = normalizeReleaseWorkerVars({
      APP_ENV: 'development',
      ADMIN_SECRET: 'weak',
      MAIN_HOSTNAMES: 'shop.example.com',
    });
    expect(prodFallback).toEqual({
      APP_ENV: 'production',
      SANDBOX_MODE: 'false',
      MAIN_HOSTNAMES: 'shop.example.com',
    });
  });

  it('release-payment-boundary auditReleasePaymentBuild 兼容 staging/production 与非密变量并拦截违禁变量', () => {
    const distDir = makeTempDir('accthub-dist-audit-');
    mkdirSync(join(distDir, 'accthub'), { recursive: true });
    writeFileSync(join(distDir, 'accthub', 'index.js'), 'export default {};');

    // 合法 staging 构建含非密自定义变量
    writeFileSync(
      join(distDir, 'accthub', 'wrangler.json'),
      JSON.stringify({
        upload_source_maps: false,
        vars: {
          APP_ENV: 'staging',
          SANDBOX_MODE: 'false',
          TURNSTILE_SITE_KEY: '0x4AAAAAAA',
          MAIN_HOSTNAMES: 'staging.example.com',
        },
      })
    );
    expect(() => auditReleasePaymentBuild(distDir)).not.toThrow();
    expect(() => auditReleasePaymentBuild(distDir, 'staging')).not.toThrow();
    expect(() => auditReleasePaymentBuild(distDir, 'production')).toThrow(/APP_ENV/);

    // 含开发密钥或开启沙盒必须被拦截
    writeFileSync(
      join(distDir, 'accthub', 'wrangler.json'),
      JSON.stringify({
        upload_source_maps: false,
        vars: {
          APP_ENV: 'production',
          SANDBOX_MODE: 'false',
          JWT_SECRET: 'leaked',
        },
      })
    );
    expect(() => auditReleasePaymentBuild(distDir, 'production')).toThrow(/JWT_SECRET/);
  });

  it('GET /api/health 返回 sandbox_mode 且 scripts/release-health.mjs 端到端探活通过与异常拦截', async () => {
    const { d1, close } = createTestD1Database({ applyMigrations: true });
    const server = createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://127.0.0.1:${(server.address() as { port: number }).port}`);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
      }
      const response =
        url.pathname === '/'
          ? new Response('<!doctype html><html><body>ok</body></html>', {
              status: 200,
              headers: { 'Content-Type': 'text/html; charset=utf-8' },
            })
          : await app.fetch(new Request(url, { method: req.method, headers }), {
              DB: d1,
              APP_ENV: 'staging',
              SANDBOX_MODE: 'false',
            });
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      res.end(Buffer.from(await response.arrayBuffer()));
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      const origin = `http://127.0.0.1:${port}`;

      // 直查 /api/health 响应契约
      const healthRes = await app.request(
        '/api/health',
        {},
        { DB: d1, APP_ENV: 'staging', SANDBOX_MODE: 'false' }
      );
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        runtime: 'cloudflare-workers-edge',
        env: 'staging',
        sandbox_mode: false,
      });

      // 真实执行 release-health.mjs 探活全绿（必须用异步 execFile 避免阻塞同进程 HTTP 服务事件循环，并清除代理键）
      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const k of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
        'NODE_USE_ENV_PROXY',
      ]) {
        delete cleanEnv[k];
      }
      const { stdout } = await execFileAsync(
        process.execPath,
        [join(root, 'scripts', 'release-health.mjs'), '--env', 'staging', '--url', origin],
        { encoding: 'utf8', timeout: 30_000, env: cleanEnv }
      );
      expect(JSON.parse(stdout)).toMatchObject({
        status: 'passed',
        env: 'staging',
        sandboxRoutesChecked: 4,
      });

      // 当环境不匹配时 release-health.mjs 必须以非零状态失败
      let mismatchExitCode = 0;
      try {
        await execFileAsync(
          process.execPath,
          [join(root, 'scripts', 'release-health.mjs'), '--env', 'production', '--url', origin],
          { encoding: 'utf8', timeout: 30_000, env: cleanEnv }
        );
      } catch (err) {
        mismatchExitCode = (err as { code?: number }).code ?? 1;
      }
      expect(mismatchExitCode).toBe(1);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      close();
    }
  });

  it('preflight-deploy.mjs 拦截 6 类明文敏感密钥，operational-check.mjs 识别重复 refund_compensation', () => {
    // 1. preflight-deploy.mjs 明文禁令扩展验证
    for (const secretKey of [
      'DATA_ENCRYPTION_KEYS',
      'DATA_FINGERPRINT_KEY',
      'TURNSTILE_SECRET',
      'LEGACY_VAULT_SECRET',
    ]) {
      const cwd = makeTempDir('accthub-preflight-secret-');
      cpSync(join(root, 'migrations'), join(cwd, 'migrations'), { recursive: true });
      const rawToml = readFileSync(join(root, 'wrangler.toml'), 'utf8').replace(
        '[env.production.vars]\nAPP_ENV = "production"',
        `[env.production.vars]\nAPP_ENV = "production"\n${secretKey} = "leaked-plain-secret"`
      );
      writeFileSync(join(cwd, 'wrangler.toml'), rawToml);
      const res = spawnSync(
        process.execPath,
        [join(root, 'scripts', 'preflight-deploy.mjs'), '--env', 'production', '--dry-run'],
        { cwd, encoding: 'utf8' }
      );
      expect(res.status, `${secretKey} 必须被 preflight 拦截`).toBe(1);
      expect(res.stderr).toContain(secretKey);
    }

    // 2. operational-check.mjs 识别重复 refund_compensation 流水
    const opsDir = makeTempDir('accthub-ops-comp-');
    const sqliteFile = join(opsDir, 'snapshot.sqlite');
    const db = new DatabaseSync(sqliteFile);
    try {
      db.exec(readFileSync(join(root, 'migrations', '0000_accthub_baseline.sql'), 'utf8'));
      db.exec(`
        INSERT INTO users (id, email, display_name, password_hash, balance, promo_balance)
          VALUES (1, 'comp@example.test', 'comp', 'unused', 20, 0);
        INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_no)
          VALUES (1, 'refund_compensation', 10, 10, 'ORD-COMP-DUP'),
                 (1, 'refund_compensation', 10, 20, 'ORD-COMP-DUP');
      `);
    } finally {
      db.close();
    }
    const opsRes = spawnSync(
      process.execPath,
      [join(root, 'scripts', 'operational-check.mjs'), '--snapshot', sqliteFile],
      { encoding: 'utf8' }
    );
    expect(opsRes.status).toBe(1);
    const report = JSON.parse(opsRes.stdout) as {
      status: string;
      findings: Array<{ check: string; channel: string; count: number }>;
    };
    expect(report.status).toBe('blocked');
    expect(report.findings).toEqual(
      expect.arrayContaining([{ check: 'duplicate_event', channel: 'cash-refund_compensation', count: 1 }])
    );
  }, 15_000);

  it('arch-guard.mjs 精准拦截大小写 .prepare(、组件/页面裸 fetch(、Service 运行时 drizzle-orm 并放行合法写法', async () => {
    const { scanRepo } = await import('../../scripts/arch-guard.mjs');
    const repoDir = makeTempDir('accthub-arch-guard-');
    mkdirSync(join(repoDir, 'shared'), { recursive: true });
    mkdirSync(join(repoDir, 'src', 'components'), { recursive: true });
    mkdirSync(join(repoDir, 'src', 'pages'), { recursive: true });
    mkdirSync(join(repoDir, 'src', 'i18n', 'locales'), { recursive: true });
    mkdirSync(join(repoDir, 'worker', 'domains', 'orders'), { recursive: true });
    for (const loc of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
      writeFileSync(join(repoDir, 'src', 'i18n', 'locales', `${loc}.ts`), 'export const x = { ok: "ok" };\n');
    }

    // 合法放行文件：注释内 .prepare(/fetch(、URL 字符串后正常逻辑、.refetch()、纯类型 import type { SQL }
    writeFileSync(
      join(repoDir, 'src', 'components', 'SafeCard.tsx'),
      `// fetch('/bad') db.prepare('select 1')\nexport function SafeCard({ refetch }: { refetch: () => void }) {\n  const url = 'https://example.com';\n  refetch();\n  return url;\n}\n`
    );
    writeFileSync(
      join(repoDir, 'worker', 'domains', 'orders', 'safe.service.ts'),
      `import type { SQL } from 'drizzle-orm';\nimport { type AnyColumn } from 'drizzle-orm';\nexport type Cond = SQL | AnyColumn;\n`
    );
    const cleanReport = scanRepo(repoDir);
    expect(cleanReport.violations).toEqual([]);

    // 注入 5 类违规样本验证精准拦截
    writeFileSync(
      join(repoDir, 'worker', 'domains', 'orders', 'bad.repo.ts'),
      `export function q(client: { PREPARE: (s: string) => unknown }) { return client.PREPARE('SELECT 1'); }\n`
    );
    writeFileSync(
      join(repoDir, 'src', 'components', 'BadComp.tsx'),
      `export function BadComp() { return fetch('/api/test'); }\n`
    );
    writeFileSync(
      join(repoDir, 'src', 'pages', 'BadPage.tsx'),
      `export function BadPage() { return window.fetch('/api/test'); }\n`
    );
    writeFileSync(
      join(repoDir, 'worker', 'domains', 'orders', 'bad.service.ts'),
      `import { type SQL, eq } from 'drizzle-orm';\nexport const fn = () => [eq, null as unknown as SQL];\n`
    );
    writeFileSync(
      join(repoDir, 'worker', 'domains', 'orders', 'bad.routes.ts'),
      `import type { SQL } from 'drizzle-orm';\nexport type R = SQL;\n`
    );
    // 盲区覆盖样本：URL 字符串含中文逃逸、可选链 fetch?.( / globalThis?.fetch(、Service 运行时 export 重导出
    writeFileSync(
      join(repoDir, 'src', 'pages', 'UrlZh.tsx'),
      `export function UrlZh() {\n  const msg = 'https://example.com/中文泄露';\n  return <div>{/* 合法中文注释 */}{msg}</div>;\n}\n`
    );
    writeFileSync(
      join(repoDir, 'src', 'components', 'BadOptionalFetch.tsx'),
      `export function BadOptionalFetch() {\n  return [fetch?.('/api/a'), globalThis?.fetch('/api/b')];\n}\n`
    );
    writeFileSync(
      join(repoDir, 'worker', 'domains', 'orders', 'bad-reexport.service.ts'),
      `export { eq } from 'drizzle-orm';\n`
    );
    writeFileSync(
      join(repoDir, 'worker', 'domains', 'orders', 'safe-reexport.service.ts'),
      `export type { SQL } from 'drizzle-orm';\nexport { type AnyColumn } from 'drizzle-orm';\n`
    );

    const badReport = scanRepo(repoDir);
    expect(
      badReport.violations.some((v: string) => v.includes('bad.repo.ts') && v.includes('.prepare('))
    ).toBe(true);
    expect(badReport.violations.some((v: string) => v.includes('BadComp.tsx') && v.includes('fetch()'))).toBe(
      true
    );
    expect(badReport.violations.some((v: string) => v.includes('BadPage.tsx') && v.includes('fetch()'))).toBe(
      true
    );
    expect(
      badReport.violations.some((v: string) => v.includes('bad.service.ts') && v.includes('drizzle-orm'))
    ).toBe(true);
    expect(
      badReport.violations.some((v: string) => v.includes('bad.routes.ts') && v.includes('drizzle-orm'))
    ).toBe(true);
    expect(badReport.violations.some((v: string) => v.includes('UrlZh.tsx') && v.includes('中文泄露'))).toBe(
      true
    );
    expect(
      badReport.violations.some((v: string) => v.includes('BadOptionalFetch.tsx') && v.includes('fetch()'))
    ).toBe(true);
    expect(
      badReport.violations.some(
        (v: string) => v.includes('bad-reexport.service.ts') && v.includes('drizzle-orm')
      )
    ).toBe(true);
    expect(badReport.violations.some((v: string) => v.includes('safe-reexport.service.ts'))).toBe(false);
  });
});
