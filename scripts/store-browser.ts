import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { chromium, expect, firefox, type Locator, type Page, type Request, webkit } from '@playwright/test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../apps/api/app.ts';
import { requestWithdrawal } from '../packages/finance/index.ts';
import { inspect } from '../packages/finance/reconcile.ts';
import { processNext } from '../packages/jobs/timeline.ts';
import { balance } from '../packages/ledger/index.ts';
import { drainMail } from '../packages/mail/index.ts';
import { orderAnswers, setForm } from '../packages/store/forms.ts';
import { configureLimit } from '../packages/store/fulfillment.ts';
import { fixture } from './store-fixture.ts';
import { waitForMemory } from './temporary-postgres.ts';

const launches = {
  chromium: () => chromium.launch(),
  firefox: () => firefox.launch(),
  webkit: () => webkit.launch(),
  chrome: () => chromium.launch({ channel: 'chrome' }),
  msedge: () => chromium.launch({ channel: 'msedge' }),
};
const explicit = process.env.PLAYWRIGHT_PROJECTS;
const projects =
  explicit === undefined
    ? [
        'chromium',
        ...[firefox, webkit]
          .filter((engine) => {
            if (existsSync(engine.executablePath())) return true;
            console.warn(`未安装 ${engine.name()}，跳过该引擎`);
            return false;
          })
          .map((engine) => engine.name()),
      ]
    : [...new Set(explicit.split(',').map((v) => v.trim()))];
const languages = [
  ['en', 'Personal license', 'Sign in', 'Buy', 'Cancel'],
  ['ko', '개인용 라이선스', '로그인', '구매', '취소'],
  ['ja', '個人ライセンス', 'ログイン', '購入', 'キャンセル'],
  ['zh-TW', '單人數位授權', '登入', '購買', '取消'],
  ['zh-CN', '单人数字授权', '登录', '购买', '取消'],
] as const;
const mobile = { width: 360, height: 800 };
const desktop = { width: 1440, height: 900 };
async function checkLayout(page: Page, label: string) {
  const overflow = await page.evaluate(() => {
    const issues: string[] = [];
    for (const el of document.querySelectorAll(
      'html,header,main,dialog[open],.login .cover section, main article'
    )) {
      if (el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        issues.push(`${el.tagName}.${el.className} ${el.scrollWidth}/${el.clientWidth}`);
    }
    return issues;
  });
  expect(overflow, label).toEqual([]);
}
async function frameLoad(page: Page) {
  // 在本地测试页限定单线程负载，最多持续一分钟，页面跳转自动释放。
  return page.context().browser()?.browserType().name() === 'webkit' && process.env.ACCT_FRAME_LOAD === '1'
    ? await page.evaluateHandle(() => {
        const start = performance.now();
        let last = start;
        let worst = 0;
        let frames = 0;
        function busy() {
          const now = performance.now();
          worst = Math.max(worst, now - last);
          last = now;
          frames++;
          if (now - start > 60000) return;
          while (performance.now() - now < 28) Math.sqrt(performance.now());
          requestAnimationFrame(busy);
        }
        requestAnimationFrame(busy);
        return () => ({ frames, worst });
      })
    : undefined;
}
async function reportLoad(load: Awaited<ReturnType<typeof frameLoad>>, label: string) {
  if (load) {
    const stats = await load.evaluate((read) => read());
    await load.dispose();
    expect(stats.frames).toBeGreaterThan(1);
    console.log(label, 'WebKit 负载帧数及最大帧间隔毫秒', stats.frames, stats.worst);
  }
}

// WebKit 无头模式的稳定性检查依赖连续动画帧。按独立时钟采样可点击区域，
// 连续三次位置一致且中心未被遮挡后，用真实鼠标点击，业务断言仍检查操作结果。
async function clickButton(page: Page, button: Locator) {
  if (page.context().browser()?.browserType().name() !== 'webkit') return button.click({ timeout: 6000 });
  await expect(button).toBeVisible();
  await expect(button).toBeEnabled();
  await button.evaluate((el) =>
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
  );
  let previous = '';
  let stable = 0;
  let point = { x: 0, y: 0 };
  await expect
    .poll(
      async () => {
        const box = await button.evaluate(
          (el) => {
            const { left, top, width, height } = el.getBoundingClientRect();
            const x = left + width / 2,
              y = top + height / 2;
            if (
              document.fonts.status !== 'loaded' ||
              document.hidden ||
              el.matches(':disabled,[aria-disabled=true]') ||
              !el.contains(document.elementFromPoint(x, y))
            )
              return null;
            return { x, y, width, height };
          },
          undefined,
          { timeout: 1500 }
        );
        const key = JSON.stringify(box);
        stable = box ? (key === previous ? stable + 1 : 1) : 0;
        previous = key;
        if (box) point = box;
        return stable;
      },
      { intervals: [40], timeout: 6000, message: '按钮中心需可命中且位置稳定' }
    )
    .toBeGreaterThanOrEqual(3);
  await page.mouse.click(point.x, point.y);
}

async function languagesAt(page: Page, stage: 'login' | 'buy') {
  const closeAccess = async () => {
    const dialog = page.locator('#access:modal');
    await expect(dialog).toHaveCSS('opacity', '1');
    await expect(dialog).toHaveCSS('transform', 'none');
    await expect(dialog).toHaveAccessibleName(/\S/);
    await expect(dialog).toHaveAccessibleDescription(/\S/);
    await dialog.locator('[data-close-access]').click();
    await expect(page.locator('#access')).toBeHidden();
  };
  if (stage === 'login') await closeAccess();
  for (const size of [desktop, mobile]) {
    await page.setViewportSize(size);
    for (const [lang, title, login, buy, cancel] of languages) {
      await page.locator('header select').selectOption(lang);
      if (stage === 'login') await page.click('.sign');
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
      if (stage === 'login') {
        await expect(page.locator('#auth-submit')).toHaveText(login);
      } else {
        await clickButton(page, page.getByRole('button', { name: buy, exact: true }));
        const modal = page.getByRole('dialog');
        await expect(modal).toHaveAccessibleName(`${buy} · ${title}`);
        await expect(modal).toContainText('12.90');
        await expect(modal.locator('#preflight')).toContainText('50.00');
        await expect(modal.locator('#wallet-estimate')).toContainText('37.10');
        await checkLayout(page, `${stage} ${lang} ${size.width}`);
        await modal.getByRole('button', { name: cancel, exact: true }).click();
        await expect(modal).toHaveCount(0);
      }
      await checkLayout(page, `${stage} ${lang} ${size.width}`);
      if (stage === 'login') await closeAccess();
    }
  }
}
if (!process.env.ACCT_TEST_URL) throw new Error('仅支持独立测试库');
const client = postgres(process.env.ACCT_TEST_URL, { connection: { 'accthub.tenant': 'system' } });
const db = drizzle(client);
const app = createApp(db);
app.use('/*', serveStatic({ root: './apps/web/build' }));
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
try {
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未获取测试端口');
  for (const project of projects) {
    if (!Object.hasOwn(launches, project)) throw new Error(`未知浏览器 ${project}`);
    await waitForMemory(project);
    const browser = await launches[project as keyof typeof launches]();
    try {
      console.log(`开始浏览器回归 ${project} ${browser.version()}`);
      const { tenant, buyer, slug, email, password } = await fixture(db);
      // 毛利 790 分按 6330 基点分配，只有领取后才应产生 500 分可提现佣金。
      const beneficiary = crypto.randomUUID();
      await db.execute(
        sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${beneficiary},'agent@example.org','-','agent')`
      );
      await db.execute(
        sql`insert into agent_relations(tenant,buyer,parent,bps) values(${tenant},${buyer},${beneficiary},6330)`
      );
      const translations = Object.fromEntries(
        languages
          .filter(([lang]) => lang !== 'zh-CN')
          .map(([lang, title]) => [lang, { title, category: '', description: '' }])
      );
      await db.execute(
        sql`update offers set translations=${JSON.stringify(translations)}::jsonb where tenant=${tenant}`
      );
      const page = await browser.newPage({ viewport: mobile });
      const errors: string[] = [];
      const closed = () => expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15000 });
      const pending = new Set<Request>();
      page.on('request', (r) => {
        if (new URL(r.url()).pathname.startsWith('/api/')) pending.add(r);
      });
      page.on('requestfinished', (r) => pending.delete(r));
      page.on('requestfailed', (r) => pending.delete(r));
      const logout = async () => {
        await page.click('#logout');
        await page.click('.sign');
        await expect(page.locator('#register-mode')).toBeVisible();
        await expect(page.locator('#auth-submit')).toBeEnabled();
        // 等登录页的店铺和登录方式查询完成，再整页跳转，避免中断尚未读完的响应。
        await expect.poll(() => pending.size).toBe(0);
      };
      page.on('response', (r) => {
        if (r.status() >= 500) {
          const failure = [r.status(), new URL(r.url()).pathname].join(' ');
          console.error(failure);
          errors.push(failure);
        }
      });
      page.on('dialog', (dialog) => {
        errors.push(dialog.type());
        void dialog.dismiss();
      });
      page.on('pageerror', (e) => errors.push(e.message));
      page.setDefaultTimeout(15000);
      await page.goto(`http://127.0.0.1:${addr.port}/`);
      const load = await frameLoad(page);
      await page.click('.sign');
      await page.fill('[name=slug]', slug);
      if (project === 'webkit') {
        // 不等待上一轮动画消退，交替检查键盘关闭和指针关闭。
        for (let cycle = 0; cycle < 6; cycle++) {
          const access = page.locator('#access:modal');
          await expect(access).toBeVisible();
          if (cycle % 2 === 0) await page.keyboard.press('Escape');
          else await access.locator('[data-close-access]').click();
          await expect(page.locator('#access')).toHaveCSS('display', 'none');
          await page.locator('.sign').focus();
          await page.keyboard.press('Enter');
        }
      }
      await languagesAt(page, 'login');
      await page.click('.sign');
      await page.fill('[name=email]', email);
      await page.fill('[name=password]', password);
      await page.click('#auth-submit');
      await page.locator('#nav-store').click();
      await languagesAt(page, 'buy');
      await reportLoad(load, '购买');
      // 服务器已提交但浏览器未收到回执，刷新后只允许重试原请求。
      const requests: string[] = [];
      page.on('request', (req) => {
        if (new URL(req.url()).pathname === '/api/orders' && req.method() === 'POST')
          requests.push(req.postData() ?? '');
      });
      let committed = false;
      await page.route('**/api/orders', async (route) => {
        if (route.request().method() !== 'POST') return route.continue();
        committed = (await route.fetch()).ok();
        await route.abort();
      });
      await page.locator('header select').selectOption('en');
      await page.getByRole('button', { name: 'Buy', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Buy', exact: true }).click();
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
      expect(committed).toBe(true);
      await page.unroute('**/api/orders');
      await page.waitForLoadState('networkidle');
      await expect.poll(() => pending.size).toBe(0);
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await page.locator('header select').selectOption('ko');
      // 确认刷新后的订单已加载，未确认原请求时不允许另行退款。
      await expect(page.locator('html')).toHaveAttribute('lang', 'ko');
      await expect(page.getByRole('button', { name: '환불', exact: true })).toBeDisabled();
      await page.getByRole('alert').getByRole('button', { name: '다시 시도', exact: true }).click();
      await expect(page.getByRole('dialog')).toBeVisible();
      await expect(page.locator('dialog input[name=coupon]')).toBeDisabled();
      await expect(page.locator('#wallet-estimate')).toHaveCount(0);
      await page.getByRole('dialog').getByRole('button', { name: '다시 시도', exact: true }).click();
      await closed();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      await expect(page.getByRole('button', { name: '환불', exact: true })).toHaveCount(1);
      await expect(page.getByRole('button', { name: '환불', exact: true })).toBeEnabled();
      await page.setViewportSize(desktop);
      const finish = async (operation: 'refund' | 'claim', name: string, retry: string) => {
        const button = page.getByRole('button', { name, exact: true });
        const row = page.locator('.order').filter({ has: button });
        const id = await row.getAttribute('data-order');
        if (!id) throw new Error('缺少订单号');
        const path = `**/api/orders/${id}/${operation}`;
        const modal = page.getByRole('dialog');
        await button.click();
        await expect(modal.locator('#confirm-order-id')).toHaveText(id);
        if (operation === 'refund') await expect(modal.locator('#wallet-estimate')).toContainText('50.00');
        let success = false;
        await page.route(path, async (route) => {
          success = (await route.fetch()).ok();
          await route.abort();
        });
        await modal.getByRole('button', { name, exact: true }).click();
        await expect(modal.getByRole('alert')).toBeVisible();
        expect(success).toBe(true);
        await page.unroute(path);
        await expect(modal.locator('#wallet-estimate')).toHaveCount(0);
        await page.waitForLoadState('networkidle');
        await expect.poll(() => pending.size).toBe(0);
        await page.reload();
        const banner = page.locator('#pending-order');
        await expect(banner).toContainText(id);
        await expect(banner).toContainText(name);
        await banner.getByRole('button', { name: retry, exact: true }).click();
        await expect(modal.locator('#confirm-order-id')).toHaveText(id);
        const [replay] = await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === `/api/orders/${id}/${operation}` &&
              r.request().method() === 'POST'
          ),
          modal.getByRole('button', { name: retry, exact: true }).click(),
        ]);
        expect(replay.ok()).toBe(true);
        await closed();
        await expect(banner).toHaveCount(0);
        return id;
      };
      await page.locator('header select').selectOption('ja');
      const refunded = await finish('refund', '返金', '再試行');
      expect(await balance(db, tenant, `wallet:${beneficiary}`)).toBe(0n);
      await expect(page.locator('.order')).toContainText('返金済み');
      await page.locator('header select').selectOption('zh-TW');
      await page.getByRole('button', { name: '購買', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: '購買', exact: true }).click();
      await closed();
      await page.locator('header select').selectOption('zh-CN');
      const claimed = await finish('claim', '领取授权', '重试');
      expect(claimed).not.toBe(refunded);
      await expect(page.getByText('复制授权编号')).toBeVisible();
      // 领取回执重放后，先等待订单刷新完成，再定位同一订单的详情入口。
      await expect.poll(() => pending.size, { timeout: 15000 }).toBe(0);
      const detailLoad = await frameLoad(page);
      const openDetail = page.locator(`[data-detail="${claimed}"]`);
      await expect(openDetail).toHaveAccessibleName('订单详情');
      await clickButton(page, openDetail);
      const detail = page.locator('#order-detail');
      await expect(detail).toContainText('付款明细');
      await detail.getByText('交付快照').click();
      await expect(detail).toContainText('质保');
      await checkLayout(page, '订单详情');
      await reportLoad(detailLoad, '详情');
      await detail.getByRole('button', { name: '隐藏' }).click();
      const search = page.locator('#order-search');
      await search.locator('input').fill(refunded);
      await search.locator('button[type=submit]').click();
      await expect(page.locator('.order')).toHaveCount(1);
      await expect(page.locator('.order')).toContainText('已退款');
      await page.locator('#clear-orders').click();
      await expect(search.locator('input')).toHaveValue('');
      await expect(page.locator('.order')).toHaveCount(2);
      await checkLayout(page, '桌面领取');
      await page.setViewportSize(mobile);
      await checkLayout(page, '移动领取');
      await page.locator('#assets > summary').click();
      const due = page.locator('#due-assets');
      await due.click();
      await expect(due).toHaveAttribute('aria-pressed', 'true');
      await page.locator('#assets select:has(option[value="due"])').selectOption('all');
      await expect(due).toHaveAttribute('aria-pressed', 'false');
      const again = page.locator('#assets').getByRole('button', { name: /再次购买/ });
      await expect(again).toHaveCount(1);
      await checkLayout(page, '移动资产');
      await again.click();
      await expect(page.getByRole('dialog')).toContainText('12.90');
      await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).click();
      await page.locator('#assets').getByRole('button', { name: '售后', exact: true }).click();
      await expect(page.locator('article > details[open] > summary')).toContainText(claimed.slice(-8));
      await expect(page.locator('article > details[open]')).toContainText('交付快照');
      await page.getByLabel('问题类型').selectOption('description');
      await page.getByLabel('描述问题，请勿发送密码或卡密').fill('说明与版本不符');
      await page.getByRole('button', { name: '发送', exact: true }).click();
      await expect(page.getByText('说明与版本不符', { exact: false })).toBeVisible();
      await expect(page.locator('article details[open] [role=status]')).toBeVisible();
      await checkLayout(page, '移动售后');
      await page.waitForLoadState('networkidle');
      await expect.poll(() => pending.size).toBe(0);
      await page.reload();
      expect(await balance(db, tenant, `wallet:${beneficiary}`)).toBe(500n);
      await requestWithdrawal(db, { tenant, buyer: beneficiary }, crypto.randomUUID(), 500n);
      await page.click('#nav-finance');
      await page.getByText('财务期间与巡检', { exact: true }).click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByText('导出 CSV', { exact: true }).click(),
      ]);
      const csv = await (await import('node:fs/promises')).readFile(await download.path(), 'utf8');
      expect(csv.startsWith('\uFEFF')).toBe(true);
      expect(csv).toContain('12.90');
      await download.delete();
      await page.getByText('渠道日结核对', { exact: true }).click();
      const statement = page
        .locator('details')
        .filter({ has: page.getByText('渠道日结核对', { exact: true }) });
      await statement.locator('input[type=file]').setInputFiles({
        name: 'activity.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(
          'created_utc,payment_intent_id,source_id,reporting_category,currency,gross,fee,net\n2025-01-01 00:00:00,pi_preview,ch_example,charge,cny,5,0.03,4.97'
        ),
      });
      await statement.getByLabel('Stripe 商户账号').fill('acct_preview');
      await statement.getByRole('button', { name: '预览差异' }).click();
      await expect(statement.getByRole('status')).toContainText('仅渠道');
      await expect(statement.getByRole('button', { name: '核对', exact: true })).toBeDisabled();
      await statement.locator('input[type=file]').setInputFiles({
        name: 'settlement.json',
        mimeType: 'application/json',
        buffer: Buffer.from(
          JSON.stringify({ tenant, day: '2025-01-01', channel: 'stripe', complete: true, rows: [] })
        ),
      });
      await statement.getByRole('button', { name: '核对', exact: true }).click();
      await expect(statement.getByText(/差异 0/)).toBeVisible();
      await statement.locator('input[type=date]').first().fill('2025-01-01');
      await statement.locator('input[type=date]').last().fill('2025-01-02');
      await statement.getByRole('button', { name: '期末检查', exact: true }).click();
      await expect(statement.getByText(/检查通过/)).toBeVisible();
      await statement.getByRole('button', { name: '确认关账' }).click();
      await page.click('dialog[data-decision] [data-choice="confirm"]');
      await expect(statement.getByText(/已关账/)).toBeVisible();
      const fetchBefore = globalThis.fetch;
      let submissions = 0;
      const endpoint = 'https://payout.invalid';
      process.env.PAYOUT_GATEWAYS = JSON.stringify([
        {
          url: endpoint,
          tenant,
          merchant: 'test',
          token: crypto.randomUUID(),
          beneficiaries: [{ buyer: beneficiary, recipient: 'test' }],
        },
      ]);
      let payload: Record<string, string> = {};
      globalThis.fetch = async (url, init) => {
        if (String(url) === `${endpoint}/payouts` && init?.method === 'POST') {
          submissions++;
          payload = JSON.parse(String(init.body));
          return Response.json({});
        }
        if (String(url) !== `${endpoint}/payouts/${payload.id}` || init?.method !== 'GET')
          throw new Error('禁止测试外呼');
        return Response.json({ ...payload, state: 'paid', reference: crypto.randomUUID() });
      };
      try {
        await page.getByRole('button', { name: '批准', exact: true }).click();
        const dispatch = page.getByRole('button', { name: '网关打款' });
        await dispatch.click();
        await page.click('dialog[data-decision] [data-choice="cancel"]');
        expect(submissions).toBe(0);
        await dispatch.click();
        await page.click('dialog[data-decision] [data-choice="confirm"]');
        await expect(page.getByText(/已打款/).first()).toBeVisible();
        expect(submissions).toBe(1);
        expect(payload.cents).toBe('500');
      } finally {
        globalThis.fetch = fetchBefore;
        delete process.env.PAYOUT_GATEWAYS;
      }
      await page.click('#nav-manage');
      const desk = page.locator('#merchant-desk');

      // 概览异步加载后会把选项卡向下推，先等布局稳定再点击。
      await expect(desk.locator('details > summary').first()).toBeVisible();
      await desk.locator('#desk-panel').getByRole('button', { name: '订单资金明细', exact: true }).click();
      await expect(desk.locator('#desk-lookup')).toHaveAttribute('aria-pressed', 'true');
      await desk.locator('[name=order]').fill(claimed);
      await desk.locator('button[type=submit]').click();
      await expect(desk).toContainText('最近 100 条凭证');
      await expect(desk).toContainText('12.90');
      await page.click('#desk-analysis');
      await expect(page.locator('#desk-analysis-result')).toContainText('12.90');
      await page.click('#desk-by-batch');
      await expect(page.locator('#desk-analysis-result')).toContainText('12.90');
      await checkLayout(page, '移动经营工作台');
      await page.click('#manage-group-products');
      await page.click('#manage-supply');
      await expect(page.locator('#supply')).toContainText('近 30 天上游采购质量');
      await expect(page.locator('#supply-trace')).toBeVisible();
      await expect(page.locator('[data-supply-sku] [data-suggested]').first()).toBeVisible();
      await checkLayout(page, '移动供应');
      await page.click('#manage-group-system');
      await page.click('#manage-rotation');
      for (const scope of ['卡密', '验证器', '邮件']) {
        const title = page.getByText(`${scope}密钥轮换`, { exact: true });
        const panel = title.locator('..');
        await expect(title).toBeVisible();
        // 请求结束时上方组件可能尚未完成渲染。先将标题移至视口中部，再由浏览器检查点击位置。
        await expect.poll(() => pending.size).toBe(0);
        await title.evaluate((element) => element.scrollIntoView({ block: 'center' }));
        await expect(title).toBeInViewport({ ratio: 1 });
        await title.click();
        await expect(panel).toHaveAttribute('open', '');
        await panel.getByRole('button', { name: '启用版本 2', exact: true }).click();
        await expect(panel.getByText(/当前版本 · 2/)).toBeVisible();
      }
      await page.click('#manage-trading');
      await page.getByText('暂停交易', { exact: true }).first().click();
      await page.fill('input[name=reason]', '维护');
      await page.getByRole('button', { name: '暂停交易', exact: true }).click();
      await expect(page.getByRole('button', { name: '恢复交易', exact: true })).toBeVisible();
      await page.click('#nav-store');
      await expect(page.getByRole('button', { name: '购买', exact: true })).toBeDisabled();
      await page.click('#nav-manage');
      await page.click('#manage-group-system');
      await page.click('#manage-trading');
      await page.fill('input[name=reason]', '维护结束');
      await page.getByRole('button', { name: '恢复交易', exact: true }).click();
      await expect(page.getByText('暂停交易', { exact: true }).first()).toBeVisible();
      await page.click('#manage-group-products');
      await page.click('#manage-catalog');
      await page.fill('#voucher-form [name=cents]', '12.90');
      await page.click('#voucher-form button');
      const code = await page.locator('#voucher-code').textContent();
      if (!code) throw new Error('未生成兑换码');
      await page.click('#nav-account');
      await page.fill('[name=bps]', '1000');
      const [saved] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/referrals') && r.request().method() === 'POST'),
        page.locator('form:has([name=bps]) button[type=submit]').click(),
      ]);
      expect(saved.status()).toBe(200);
      const invitation = await page.locator('input[aria-label="邀请注册"]').inputValue();
      const [admin] = await db.execute<{ buyer: string; sku: string }>(
        sql`select buyer,sku from accounts join offers using(tenant) where tenant=${tenant} and role='admin' and title='单人数字授权'`
      );
      const owner = { tenant, buyer: admin.buyer, role: 'admin' as const };
      await setForm(db, owner, admin.sku, {
        revision: 0,
        days: 3,
        fields: [{ label: '接收邮箱', kind: 'email', required: true, limit: 80, options: [] }],
      });
      await logout();
      await page.waitForLoadState('networkidle');
      await page.goto(invitation);
      await expect(page.locator('#register-mode')).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('[name=slug]')).toHaveValue(slug);
      // 先等邀请页的异步商品列表就绪，避免移动端提交时表单被新内容推离点击位置。
      await expect(page.getByText('单人数字授权', { exact: true })).toBeVisible();
      await page.fill('[name=email]', 'guest@example.com');
      await page.fill('[name=password]', password);
      const [registered] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/auth/register') && r.request().method() === 'POST',
          { timeout: 15000 }
        ),
        page.locator('#auth-submit').click(),
      ]);
      expect(registered.status()).toBe(200);
      await expect(page.locator('#nav-store')).toBeVisible({ timeout: 15000 });
      await page.getByRole('button', { name: '购买', exact: true }).click();
      const contact = page.getByRole('dialog').getByLabel('接收邮箱');
      await contact.fill('receipt@example.org');
      await page.getByRole('dialog').getByRole('button', { name: '锁定库存并补款' }).click();
      await expect(page.locator('#funding time')).toBeVisible();
      await expect(page.getByRole('timer')).toHaveText(/^1[45]:[0-5]\d$/);
      await expect(page.locator('#payment-split')).toContainText('12.90');
      expect(await page.evaluate(() => JSON.stringify(sessionStorage).includes('receipt@example.org'))).toBe(
        false
      );
      await page.waitForLoadState('networkidle');
      await expect.poll(() => pending.size).toBe(0);
      await page.reload();
      await expect(page.locator('#funding')).toContainText('12.90');
      await page.fill('#redeem-form input', code);
      await page.click('#redeem-form button');
      await expect(page.locator('#redeem-form [role=status]')).toContainText('12.90');
      await expect(page.getByRole('button', { name: '申请退款', exact: true })).toHaveCount(0);
      const policy = { minutes: 60, capacity: 1, version: 0, reviewCents: '1000' };
      expect(await configureLimit(db, { tenant, buyer: admin.buyer }, policy)).toBe(true);
      await page.click('#resume-buy');
      await page.getByRole('dialog').getByRole('button', { name: '购买', exact: true }).click();
      await closed();
      await expect(page.getByText('店铺已达发货上限，请稍后再试。', { exact: true })).toBeVisible();
      expect(
        await configureLimit(db, { tenant, buyer: admin.buyer }, { ...policy, capacity: 0, version: 1 })
      ).toBe(true);
      await page.click('#resume-buy');
      await page.getByRole('dialog').getByRole('button', { name: '购买', exact: true }).click();
      await expect(page.locator('.order').filter({ hasText: '待审核' })).toHaveCount(1);
      const [placed] = await db.execute<{ id: string }>(
        sql`select id from purchases where tenant=${tenant} and sku=${admin.sku} and state='reserved'`
      );
      expect((await orderAnswers(db, owner, placed.id, true))?.items[0].value).toBe('receipt@example.org');
      const center = page.locator('#payment-results');
      await expect(center).toContainText('已成交');
      await center.getByRole('button', { name: /订单详情/ }).click();
      await expect(detail).toContainText(placed.id);
      await expect(detail).toContainText('待审核');
      await detail.getByRole('button', { name: '隐藏' }).click();
      await center.locator('summary').click();
      await expect(page.getByRole('button', { name: '领取授权', exact: true })).toHaveCount(0);
      await page.getByRole('button', { name: '申请退款', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: '申请退款', exact: true }).click();
      await closed();
      await expect(page.locator('#nav-manage')).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has('invite')).toBe(false);
      await logout();
      // 此处只允许进程内模拟投递，禁止发送外部邮件。
      process.env.RESEND_API_KEY = 'mock';
      process.env.MAIL_FROM = 'store@example.org';

      const messages: string[] = [];
      const original = globalThis.fetch;
      globalThis.fetch = async (url, request) => {
        if (String(url) !== 'https://api.resend.com/emails') throw new Error('禁止测试外呼');
        messages.push(JSON.parse(String(request?.body)).text);
        return Response.json({ id: 'test' });
      };
      try {
        await page.waitForLoadState('networkidle');
        await expect.poll(() => pending.size).toBe(0);
        await page.goto(`http://127.0.0.1:${addr.port}/?shop=${slug}`);
        await page.click('.sign');
        await page.getByText('游客购买', { exact: true }).click();
        await page.locator('details:has(input[name=email]) [name=email]').fill('visitor@example.com');
        await page.getByRole('button', { name: '发送登录码' }).click();
        await expect(page.locator('[name=code][autocomplete=one-time-code]')).toBeVisible();
        await drainMail(db, tenant);
        const code = messages.map((v) => v.split('\n')[1]).find((v) => v?.length === 24);
        if (!code) throw new Error('未生成游客登录码');
        await page.locator('[name=code][autocomplete=one-time-code]').fill(code);
        await page.locator('details:has(input[name=code]) button[type=submit]').click();
        await page.click('#nav-account');
        await expect(page.getByText('visitor@example.com', { exact: true })).toBeVisible();
        await expect(page.locator('#password-form')).toHaveCount(0);
      } finally {
        globalThis.fetch = original;
        delete process.env.RESEND_API_KEY;
        delete process.env.MAIL_FROM;
      }
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      for (let i = 0; i < 6; i++) expect(await processNext(db, tenant)).toBe('done');
      expect(await balance(db, tenant, 'unearned')).toBe(0n);
      expect(await balance(db, tenant, 'sales')).toBe(1290n);
      expect(
        (await db.transaction((tx) => inspect(tx, tenant), { isolationLevel: 'repeatable read' })).count
      ).toBe(0);
      console.log(`${project} 五语双视口、移动购买重试、桌面退款重购领取、时间线及对账通过`);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
  await client.end();
}
