import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';
import { buildMultilingualErrorPatterns } from '../../shared/constants/error-patterns';
import { ERROR_MESSAGE_PATTERN } from '../../src/i18n/toast-keywords';

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsx(full));
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

function findJsxOpenTags(src: string, tagName: string): Array<{ start: number; end: number; raw: string }> {
  const results: Array<{ start: number; end: number; raw: string }> = [];
  const re = new RegExp(`<${tagName}\\b`, 'g');
  for (const m of src.matchAll(re)) {
    const idx = m.index ?? 0;
    const lineStart = src.lastIndexOf('\n', idx) + 1;
    const linePrefix = src.slice(lineStart, idx).trim();
    if (linePrefix.startsWith('//') || linePrefix.startsWith('*') || linePrefix.startsWith('{/*')) continue;
    let i = idx + tagName.length + 1;
    let braceDepth = 0;
    let quote: string | null = null;
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        results.push({ start: idx, end: i + 1, raw: src.slice(idx, i + 1) });
        break;
      }
      i += 1;
    }
  }
  return results;
}

describe('Wave 51：第五轮收官 5 语种错误全量对齐、Toast 语义覆盖、原生 Dialog 焦点还原与纯图标 ARIA 门禁', () => {
  it('1. Wave 44–50 新增 34 条 SaaS 域名冲突/直收补款/套餐拼团秒杀/OAuth/售后换新互斥错误 5 语种精准对齐且 Toast 100% 识别', () => {
    const patterns = buildMultilingualErrorPatterns({} as never);
    expect(patterns.length).toBeGreaterThanOrEqual(170);

    const cases: Array<[string, string, number, string, string[]?]> = [
      [
        '生产环境已关闭免回调沙盒直充，请使用充值卡密 (CDK) 或真实支付网关回调',
        'FORBIDDEN',
        403,
        'sandbox top-up is disabled',
      ],
      ['账户状态异常，充值未能入账', 'CONFLICT', 409, 'abnormal account status'],
      ['会员账号不存在', 'NOT_FOUND', 404, 'Member account not found'],
      [
        '不能绑定平台主站、其父子域名或系统保留域名，请填写您自己的独立域名',
        'VALIDATION_ERROR',
        400,
        'reserved system domains',
      ],
      ['批准授权的到期时间必须晚于当前时间', 'VALIDATION_ERROR', 400, 'in the future'],
      [
        '免费二级域基座与 SaaS CNAME 接入域不能相同或互为子域名，否则将触发反溯源 404 拦截',
        'VALIDATION_ERROR',
        400,
        'anti-origin 404',
      ],
      [
        'SaaS CNAME 接入域与已绑定分站独立域名「shop.example.com」冲突，将导致该分站触发反溯源 404 拦截',
        'CONFLICT',
        409,
        'shop.example.com',
        ['shop.example.com'],
      ],
      [
        '免费二级域基座与已绑定分站独立域名「vip.example.com」冲突，请更换二级域基座',
        'CONFLICT',
        409,
        'vip.example.com',
        ['vip.example.com'],
      ],
      [
        '主站白名单域名「main.example.com」已被分站绑定为独立域名，不可与分站域名重叠',
        'CONFLICT',
        409,
        'main.example.com',
        ['main.example.com'],
      ],
      [
        '主站白名单域名不能与 SaaS CNAME 接入域相同或为其子域名',
        'VALIDATION_ERROR',
        400,
        'Primary allowlist domains',
      ],
      ['分站尚未绑定可用独立域名，且平台未配置免费二级域基座', 'CONFLICT', 409, 'no active custom domain'],
      ['当前代理分站未激活，无法使用 OAuth 回调域名', 'FORBIDDEN', 403, 'partner storefront is inactive'],
      ['组合套餐不能包含自身作为子商品', 'VALIDATION_ERROR', 400, 'include itself'],
      ['组合套餐子商品 #99 不存在', 'NOT_FOUND', 404, '#99', ['99']],
      [
        '组合套餐子商品「Pro Seat」不属于当前站点归属，禁止跨租户捆绑',
        'FORBIDDEN',
        403,
        'Cross-tenant bundling is prohibited',
        ['Pro Seat'],
      ],
      [
        '组合套餐子商品「Mega Pack」本身也是套餐，暂不支持嵌套套餐',
        'VALIDATION_ERROR',
        400,
        'Nested bundles are not supported',
        ['Mega Pack'],
      ],
      ['该商品拼团价配置无效', 'VALIDATION_ERROR', 400, 'Invalid group-buy pricing'],
      ['生产环境已关闭内置演示收银台', 'FORBIDDEN', 403, 'demo cashier is disabled'],
      ['订单号分配冲突，请重试下单', 'CONFLICT', 409, 'allocation conflict'],
      ['订单状态已变更，请重新查询订单', 'CONFLICT', 409, 'changed concurrently'],
      [
        '原限时秒杀场次已切换结束，无法占用当前场次秒杀名额放行',
        'CONFLICT',
        409,
        'flash-sale window has ended',
      ],
      ['限时秒杀名额已抢空，无法放行', 'CONFLICT', 409, 'sold out'],
      ['订单状态已被并发变更或存在在途退款，无法完成发货写入', 'CONFLICT', 409, 'refund is in progress'],
      [
        '不支持的分站自有收款通道：wire_transfer',
        'VALIDATION_ERROR',
        400,
        'wire_transfer',
        ['wire_transfer'],
      ],
      ['未找到该分站订单', 'NOT_FOUND', 404, 'Storefront order not found'],
      ['仅平台代销的分站自有直收待补款订单支持补扣拿货底价', 'CONFLICT', 409, 'retry cost deduction'],
      ['该订单当前状态为 delivered，无需补扣底价', 'CONFLICT', 409, 'delivered', ['delivered']],
      ['该订单正在补发处理中，请稍候刷新', 'CONFLICT', 409, 'already in progress'],
      ['该规格仅支持上游履约，当前没有可用货源。', 'UPSTREAM_ERROR', 502, 'no healthy upstream source'],
      [
        '该订单存在在途未决的上游履约或售后换新采购，请等待查单落定后再执行退款',
        'CONFLICT',
        409,
        'until polling settles',
      ],
      [
        '组合套餐商品包含多子品凭证，请通过工单回复定向补发对应子品凭证',
        'CONFLICT',
        409,
        'multiple child credentials',
      ],
      [
        '拼车席位商品不支持单卡密自动换新，请在工单内人工协助席位重置',
        'CONFLICT',
        409,
        'do not support single-card automatic replacement',
      ],
      ['创建异步支付单失败', 'INTERNAL_ERROR', 500, 'Failed to create async payment intent'],
      ['无效的 USDT 应付金额', 'VALIDATION_ERROR', 400, 'Invalid USDT payable amount'],
    ];

    const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
    for (const [zhRaw, code, status, expectedEnSub, dynamicTokens = []] of cases) {
      const enText = translateApiErrorMessage(zhRaw, code, 'en', status);
      expect(enText, `en 译文未命中: ${zhRaw}`).toContain(expectedEnSub);
      expect(enText, `en 译文残留汉字: ${zhRaw}`).not.toMatch(/[\u4e00-\u9fff]/);

      for (const loc of locales) {
        const localized = translateApiErrorMessage(zhRaw, code, loc, status);
        expect(localized.trim().length, `空译文: ${loc} -> ${zhRaw}`).toBeGreaterThan(0);
        if (loc === 'ko') {
          expect(localized, `ko 译文残留汉字: ${zhRaw}`).not.toMatch(/[\u4e00-\u9fff]/);
        }
        for (const token of dynamicTokens) {
          expect(localized, `动态参数丢失: ${loc} -> ${zhRaw}`).toContain(token);
        }
        expect(ERROR_MESSAGE_PATTERN.test(localized), `Toast 错误词表未覆盖 [${loc}]: ${localized}`).toBe(
          true
        );
      }
    }
  });

  it('2. 存量高频充值卡密/密码变更/工单并发/2FA 密钥箱上限 5 语种错误全部通过 Toast 错误语义识别', () => {
    const legacyCases = [
      '该充值卡密已被兑换使用',
      '当前原密码验证失败',
      '密码已发生变化，请重新登录',
      '该账号已被列入平台黑名单，禁止执行此操作',
      '订单 ORD-100 已有处理中的售后工单（TK-100），请在现有工单中补充说明',
      '订单 ORD-100 状态已并发变更，请刷新后核对',
      '云端 2FA 密钥箱最多保存 50 条记录，请先清理无用条目',
      '该 2FA 密钥已存在于云端密钥箱中，请勿重复添加',
    ];
    const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
    for (const zhRaw of legacyCases) {
      for (const loc of locales) {
        const localized = translateApiErrorMessage(zhRaw, 'CONFLICT', loc, 409);
        expect(ERROR_MESSAGE_PATTERN.test(localized), `Toast 词表漏检 [${loc}]: ${localized}`).toBe(true);
      }
    }
  });

  it('3. 全站 TSX 组件红线：零裸 .showModal() 调用（100% 统一走 openDialogModal 锁定焦点还原）', () => {
    const tsxFiles = walkTsx(join(process.cwd(), 'src'));
    const rawShowModalCalls: string[] = [];

    for (const file of tsxFiles) {
      const src = readFileSync(file, 'utf8');
      for (const line of src.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('{/*')) continue;
        if (/\.showModal\??\.\(/.test(trimmed) || /\.showModal\(/.test(trimmed)) {
          rawShowModalCalls.push(`${relative(process.cwd(), file)}: ${trimmed}`);
        }
      }
    }

    expect(rawShowModalCalls).toEqual([]);
  });

  it('4. 全站 TSX 组件红线：所有 <button> 具备显式 type，所有纯图标按钮与 <dialog>/tablist 具备 ARIA 可访问名称', () => {
    const tsxFiles = walkTsx(join(process.cwd(), 'src'));
    const violations: string[] = [];

    for (const file of tsxFiles) {
      const rel = relative(process.cwd(), file);
      const src = readFileSync(file, 'utf8');

      for (const btn of findJsxOpenTags(src, 'button')) {
        const line = src.slice(0, btn.start).split('\n').length;
        if (!/\btype=/.test(btn.raw)) {
          violations.push(`BTN_NO_TYPE ${rel}:${line}`);
        }
        if (!/aria-label=|aria-labelledby=/.test(btn.raw)) {
          const closeIdx = src.indexOf('</button>', btn.end);
          if (closeIdx !== -1) {
            const inner = src.slice(btn.end, closeIdx).trim();
            const stripped = inner
              .replace(/<[A-Z][A-Za-z0-9]*\b[^>]*\/?>/g, '')
              .replace(/<\/[A-Z][A-Za-z0-9]*>/g, '')
              .trim();
            if (stripped === '') {
              violations.push(`ICON_BTN_NO_ARIA_LABEL ${rel}:${line}`);
            }
          }
        }
      }

      for (const dlg of findJsxOpenTags(src, 'dialog')) {
        if (!/aria-label=|aria-labelledby=/.test(dlg.raw)) {
          const line = src.slice(0, dlg.start).split('\n').length;
          violations.push(`DIALOG_NO_ARIA_LABEL ${rel}:${line}`);
        }
      }

      for (const div of findJsxOpenTags(src, 'div')) {
        if (/role=["']tablist["']/.test(div.raw) && !/aria-label=|aria-labelledby=/.test(div.raw)) {
          const line = src.slice(0, div.start).split('\n').length;
          violations.push(`TABLIST_NO_ARIA_LABEL ${rel}:${line}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
