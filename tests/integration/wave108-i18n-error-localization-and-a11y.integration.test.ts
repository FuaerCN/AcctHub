import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ErrorLang, translateApiErrorMessage } from '../../shared/constants/error-codes';

const ALL_LANGS: ErrorLang[] = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'];

function walkFiles(dir: string, ext: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(p, ext, out);
    else if (p.endsWith(ext) && !p.includes('.test.')) out.push(p);
  }
  return out;
}

function extractOpeningTags(src: string, tagName: string): Array<{ index: number; tag: string }> {
  const results: Array<{ index: number; tag: string }> = [];
  const re = new RegExp(`<${tagName}\\b`, 'g');
  for (const m of src.matchAll(re)) {
    const startIdx = m.index ?? 0;
    let i = startIdx + m[0].length;
    let brace = 0;
    let quote = '';
    while (i < src.length) {
      const ch = src[i];
      if (quote) {
        if (ch === '\\') i++;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
      } else if (ch === '{') {
        brace++;
      } else if (ch === '}') {
        if (brace > 0) brace--;
      } else if (ch === '>' && brace === 0) {
        results.push({ index: startIdx, tag: src.slice(startIdx, i + 1) });
        break;
      }
      i++;
    }
  }
  return results;
}

describe('Wave 108：13 大业务域 + 全量 Zod 契约 5 语种错误全覆盖与全仓表单/模态无障碍清零守卫', () => {
  it('[W108-1] 13 个买家/代理/批采/履约后端业务域全量 Errors.*（含动态插值）在 5 语种 100% 精准本地化', () => {
    const domains = [
      'auth',
      'account',
      'storefront',
      'orders',
      'commerce',
      'oauth',
      'payment',
      'refund',
      'tenant',
      'risk',
      'agent',
      'reseller',
      'fulfillment',
    ];
    const unmapped: string[] = [];

    for (const domain of domains) {
      const files = walkFiles(path.resolve(process.cwd(), 'worker/domains', domain), '.ts');
      for (const file of files) {
        const text = fs.readFileSync(file, 'utf8');
        const re = /Errors\.[a-zA-Z0-9_]+\(\s*(['"`])([\s\S]*?)\1/g;
        for (const m of text.matchAll(re)) {
          const raw = m[2].trim();
          if (!/[\u4e00-\u9fff]/.test(raw)) continue;
          const sample = raw.replace(/\$\{([^}]+)\}/g, (_all, expr: string) =>
            /currency/i.test(expr) ? 'USD' : /email/i.test(expr) ? 'user@example.com' : '123'
          );
          const en = translateApiErrorMessage(sample, undefined, 'en', 400);
          const ko = translateApiErrorMessage(sample, undefined, 'ko', 400);
          const ja = translateApiErrorMessage(sample, undefined, 'ja', 400);
          if (/[\u4e00-\u9fff]/.test(en) || /[\u4e00-\u9fff]/.test(ko) || en === sample || ja === sample) {
            unmapped.push(`${path.relative(process.cwd(), file)}: ${raw}`);
          }
        }
      }
    }

    expect(unmapped).toEqual([]);
  });

  it('[W108-2] shared/contracts 全量 Zod 校验文案与 agent 路由参数契约在 5 语种零未映射、零中文泄露', () => {
    const files = [
      ...walkFiles(path.resolve(process.cwd(), 'shared/contracts'), '.ts'),
      path.resolve(process.cwd(), 'worker/domains/agent/agent.routes.ts'),
    ];
    const unmapped: string[] = [];
    const zRe =
      /\.(?:min|max|email|regex|refine|positive|int|nonempty)\([^)]*(['"])([^'"]*[\u4e00-\u9fff][^'"]*)\1\s*\)/g;

    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(zRe)) {
        const raw = m[2].trim();
        const en = translateApiErrorMessage(raw, undefined, 'en', 400);
        const ko = translateApiErrorMessage(raw, undefined, 'ko', 400);
        const ja = translateApiErrorMessage(raw, undefined, 'ja', 400);
        if (/[\u4e00-\u9fff]/.test(en) || /[\u4e00-\u9fff]/.test(ko) || en === raw || ja === raw) {
          unmapped.push(`${path.relative(process.cwd(), file)}: ${raw}`);
        }
      }
    }

    expect(unmapped).toEqual([]);
  });

  it('[W108-3] 代理工作台与共享契约静态/动态参数化错误在 5 语种完整保留动态参数', () => {
    const cases: Array<{ zh: string; mustContain?: string[] }> = [
      { zh: '本店已存在标识为「gpt-plus-vip」的商品', mustContain: ['gpt-plus-vip'] },
      {
        zh: 'IP 格式无效：999.9.9.9（请填写合法的 IPv4 或 IPv6 地址，每行一个）',
        mustContain: ['999.9.9.9'],
      },
      {
        zh: '当前有 3 位直属下级正在使用此等级，请先为其调整等级后再删除。',
        mustContain: ['3'],
      },
      { zh: '测试发信失败：SMTP 535 Auth Failed', mustContain: ['SMTP 535 Auth Failed'] },
      { zh: '测试发信失败：未知错误' },
      { zh: '本店已存在优惠券码「SPRING88」', mustContain: ['SPRING88'] },
      { zh: 'API Key 商品暂不支持开通，请选择可实际交付的商品类型' },
      { zh: '该订单存在进行中或已完成的退款记录，禁止补发交付邮件' },
      { zh: 'TOTP 密钥必须为 16~64 位合法 Base32 字符（A-Z、2-7）', mustContain: ['Base32'] },
      {
        zh: '请选择有效的在线支付网关（支付宝当面付 / 易支付 / Stripe / USDT 多链）',
        mustContain: ['Stripe'],
      },
    ];

    for (const { zh, mustContain } of cases) {
      for (const lang of ALL_LANGS) {
        const out = translateApiErrorMessage(zh, undefined, lang, 400);
        expect(out.length).toBeGreaterThan(3);
        if (lang === 'en' || lang === 'ko') {
          expect(out).not.toMatch(/[\u4e00-\u9fff]/);
        }
        if (lang !== 'zh-CN') {
          expect(out).not.toBe(zh);
        }
        for (const token of mustContain || []) {
          expect(out).toContain(token);
        }
      }
    }
  });

  it('[W108-4] 全仓 src/**/*.tsx 全部 73 个 <select> 下拉框、纯图标 <button> 与模态遮罩 100% 具备无障碍属性', () => {
    const tsxFiles = walkFiles(path.resolve(process.cwd(), 'src'), '.tsx');
    const unlabeledSelects: string[] = [];
    const unlabeledIconButtons: string[] = [];
    const dialoglessOverlays: string[] = [];
    let selectCount = 0;

    for (const file of tsxFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(process.cwd(), file);

      for (const { index, tag } of extractOpeningTags(src, 'select')) {
        selectCount += 1;
        if (!/aria-label=|aria-labelledby=|\bid=/.test(tag)) {
          const before = src.slice(Math.max(0, index - 300), index);
          const lastLabelOpen = before.lastIndexOf('<label');
          const lastLabelClose = before.lastIndexOf('</label>');
          if (lastLabelOpen === -1 || lastLabelClose > lastLabelOpen) {
            const line = src.slice(0, index).split('\n').length;
            unlabeledSelects.push(`${rel}:${line}`);
          }
        }
      }

      for (const m of src.matchAll(/<button\b([\s\S]*?)>([\s\S]*?)<\/button>/g)) {
        const attrs = m[1];
        const body = m[2].trim();
        if (/aria-label=|aria-labelledby=/.test(attrs)) continue;
        const stripped = body.replace(/<[A-Z][A-Za-z0-9]*\b[^>]*\/>/g, '').trim();
        if (stripped === '' && body.length > 0) {
          const line = src.slice(0, m.index ?? 0).split('\n').length;
          unlabeledIconButtons.push(`${rel}:${line}`);
        }
      }

      if (/fixed\s+inset-0/.test(src) && !/role="dialog"|role='dialog'|role=\{/.test(src)) {
        dialoglessOverlays.push(rel);
      }
    }

    expect(selectCount).toBeGreaterThanOrEqual(73);
    expect(unlabeledSelects).toEqual([]);
    expect(unlabeledIconButtons).toEqual([]);
    expect(dialoglessOverlays).toEqual([]);
  });
});
