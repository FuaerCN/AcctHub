import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { classicBrowser } from './classic-browser.mjs';
import { verify } from './verify.mjs';

const {
  GITHUB_SHA: revision,
  PUBLIC_DEMO_URL: origin,
  DEMO_DATABASE_URL: db,
  GITHUB_REPOSITORY: repo,
} = process.env;
if (
  !/^https:\/\/accthub-demo\.[a-z0-9-]+\.workers\.dev$/.test(origin ?? '') ||
  !revision ||
  !repo ||
  !db ||
  !process.env.CLOUDFLARE_ACCOUNT_ID ||
  !process.env.CLOUDFLARE_API_TOKEN
)
  throw new Error('请检查演示地址、部署身份和三项仓库机密');
const url = new URL(db);
if (
  url.username !== 'accthub_runtime' ||
  url.pathname !== '/accthub_demo' ||
  !url.hostname.endsWith('.neon.tech') ||
  url.search ||
  url.hash ||
  !url.password
)
  throw new Error('仅允许专用 Neon 演示库运行账号');
const dir = mkdtempSync(join(tmpdir(), 'accthub-deploy-'));
const file = join(dir, 'worker.json');
try {
  writeFileSync(file, JSON.stringify({ DEMO_DATABASE_URL: db }), { mode: 0o600 });
  const env = { ...process.env };
  delete env.DEMO_DATABASE_URL;
  delete env.GH_TOKEN;
  for (const name of ['accthub-demo-rc', 'accthub-demo']) {
    const target = origin.replace('accthub-demo.', `${name}.`);
    // 会话在 UTC 零点失效，避免验收跨日时错误使用上一天的店铺。
    const untilReset = 86_400_000 - (Date.now() % 86_400_000);
    if (untilReset < 300_000) {
      console.log('等待演示业务日切换后再核对主分支和发布');
      await wait(untilReset + 1000);
    }
    const head = execFileSync('gh', ['api', `repos/${repo}/commits/main`, '--jq', '.sha'], {
      encoding: 'utf8',
    }).trim();
    if (head !== revision) throw new Error('主分支已变化，停止发布旧提交');
    execFileSync(
      'pnpm',
      [
        'exec',
        'wrangler',
        'deploy',
        '--config',
        'wrangler.jsonc',
        '--name',
        name,
        '--var',
        `DEMO_REVISION:${revision}`,
        '--secrets-file',
        file,
      ],
      { stdio: 'inherit', env }
    );
    // 发布传播期间同一地址可能交替返回两个版本，持续就绪后才发起交易。
    let consecutive = 0;
    for (let n = 0; n < 30; n++) {
      const status = await fetch(`${target}/readyz`, { signal: AbortSignal.timeout(6000) })
        .then((r) => r.json())
        .catch(() => null);
      consecutive = status?.revision === revision && status.configured ? consecutive + 1 : 0;
      if (consecutive === 6) break;
      if (n === 29) throw new Error('演示版本未就绪');
      await wait(4000);
    }
    console.log('核对演示站', target, revision);
    await verify(target, revision);
    await classicBrowser(target);
  }
} finally {
  rmSync(dir, { force: true, recursive: true });
}
