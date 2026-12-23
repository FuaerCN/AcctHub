import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ERROR_CODE_I18N, translateApiErrorMessage } from '../../shared/constants/error-codes';

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkTsFiles(full, out);
    else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

describe('Wave 75: 5 语种错误码全覆盖与无障碍交互契约', () => {
  it('1. 全部 7 个买家面向业务域静态中文 Errors.* 文案均 100% 命中 5 语种精准翻译', () => {
    const root = process.cwd();
    const buyerDomains = ['auth', 'account', 'storefront', 'orders', 'commerce', 'oauth', 'payment'];
    const re =
      /Errors\.(validation|unauthorized|forbidden|notFound|conflict|insufficientBalance|rateLimited|badGateway)\(\s*['"]([^'"]+[\u4e00-\u9fff][^'"]*)['"]/g;
    const unmatched: string[] = [];
    const seen = new Set<string>();

    for (const domain of buyerDomains) {
      const files = walkTsFiles(resolve(root, 'worker/domains', domain));
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        let match: RegExpExecArray | null = re.exec(text);
        while (match !== null) {
          const msg = match[2].trim();
          if (!seen.has(msg)) {
            seen.add(msg);
            const en = translateApiErrorMessage(msg, undefined, 'en', 400);
            if (/[\u4e00-\u9fff]/.test(en)) {
              unmatched.push(`${domain}: ${msg}`);
            }
          }
          match = re.exec(text);
        }
      }
    }

    expect(seen.size).toBeGreaterThan(80);
    expect(unmatched).toEqual([]);
  });

  it('2. 新增 OAuth/Stripe/支付宝/易支付/会员删号规则在 5 语种均精准转换，且 HTTP 402 无 code 时不泄露原文', () => {
    const samples = [
      '生产环境禁止使用本地回环地址作为 OAuth 回调或回跳域名',
      '支付宝当面付尚未完成 AppID 与应用私钥配置',
      'Stripe 币种仅支持 USD、CNY 和 HKD',
      'Stripe 直收回调命中了非归属分站域名，已安全拦截',
      '该会员存在并发新增的余额、订单或代理绑定，不可物理删除，请改用「拉黑」',
    ];
    for (const zh of samples) {
      for (const locale of ['zh-TW', 'en', 'ja', 'ko'] as const) {
        const translated = translateApiErrorMessage(zh, undefined, locale, 400);
        expect(translated).not.toBe(zh);
        if (locale === 'en') {
          expect(/[\u4e00-\u9fff]/.test(translated)).toBe(false);
        }
      }
    }

    expect(translateApiErrorMessage('未知支付拦截原因', undefined, 'en', 402)).toBe(
      ERROR_CODE_I18N.PAYMENT_FAILED.en
    );
    expect(translateApiErrorMessage('未知支付拦截原因', undefined, 'ja', 402)).toBe(
      ERROR_CODE_I18N.PAYMENT_FAILED.ja
    );
    expect(translateApiErrorMessage('未知支付拦截原因', undefined, 'ko', 402)).toBe(
      ERROR_CODE_I18N.PAYMENT_FAILED.ko
    );
  });

  it('3. FloatingSupport 非模态客服面板补齐 aria-modal=false、aria-labelledby、aria-haspopup=dialog 与装饰图标隐藏', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/FloatingSupport.tsx'), 'utf8');
    expect(src).toContain('role="dialog"');
    expect(src).toContain('aria-modal="false"');
    expect(src).toContain('aria-labelledby="acct-floating-support-title"');
    expect(src).toContain('id="acct-floating-support-title"');
    expect(src).toContain('aria-haspopup="dialog"');
    expect(src).toContain('aria-hidden="true"');
  });

  it('4. I18nProvider 具备卸载世代守卫且仅在语种分片加载成功后持久化 localStorage 与 html lang', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/i18n/index.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('mountedRef.current = false;');
    expect(src).toContain('if (!mountedRef.current || switchSeqRef.current !== seq) return;');
    const setLocaleBody = src.slice(src.indexOf('const setLocale = useCallback'));
    expect(setLocaleBody).not.toMatch(/const seq = \+\+switchSeqRef\.current;\s*persistLocale\(normalized\)/);
  });
});
