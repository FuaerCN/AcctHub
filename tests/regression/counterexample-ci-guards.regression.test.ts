import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { classifyTotpVaultError } from '../../src/features/totp/totp-vault.storage';

const readSource = (relativePath: string) =>
  fs.readFileSync(path.resolve(process.cwd(), relativePath), 'utf8');

// 允许的 data block 类型：不执行脚本，不受 script-src 限制
const DATA_SCRIPT_TYPES = new Set(['application/ld+json', 'application/json']);

/**
 * 扫描 HTML 中的 CSP 风险：无 src 的可执行内联脚本与内联事件处理器。
 */
function scanInlineRisks(html: string): string[] {
  const risks: string[] = [];
  const source = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = match[1] ?? '';
    const body = (match[2] ?? '').trim();
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1] ?? '').toLowerCase();
    const hasSrc = /\bsrc\s*=/i.test(attrs);
    if (!hasSrc && body && !DATA_SCRIPT_TYPES.has(type)) risks.push('inline-script');
  }
  for (const tag of source.match(/<[a-z][^>]*>/gi) ?? []) {
    const handler = tag.match(/\s(on[a-z]+)\s*=/i)?.[1];
    if (handler) risks.push(`inline-handler:${handler.toLowerCase()}`);
  }
  return risks;
}

/** 零依赖确定性伪随机数生成器，保证属性测试可复现。 */
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

describe('CSP 内联脚本与认证弹窗缺陷回归', () => {
  it('property_csp_guard_detects_every_inline_form_across_generated_matrix', () => {
    const random = createPrng(20261223);
    for (let index = 0; index < 120; index++) {
      const variants = [
        {
          html: `<script src="/assets/app-${index}.js"></script>`,
          risky: false,
        },
        {
          html: `<script>window.__theme=${index}</script>`,
          risky: true,
        },
        {
          html: `<script type="application/ld+json">{"index":${index}}</script>`,
          risky: false,
        },
        {
          html: `<link rel="stylesheet" href="/assets/font-${index}.css" media="print" onload="this.media='all'" />`,
          risky: true,
        },
        {
          html: `<button onclick="window.__hit=${index}">go</button>`,
          risky: true,
        },
        {
          html: `<!-- <script>window.__hidden=${index}</script> --><script src="/assets/chunk-${index}.js"></script>`,
          risky: false,
        },
      ];
      const variant = variants[Math.floor(random() * variants.length)];
      const risks = scanInlineRisks(variant.html);
      expect(risks.length > 0, `case ${index}: ${variant.html}`).toBe(variant.risky);
    }
  });

  it('counterexample_csp_inline_theme_preload_and_onload_handler', () => {
    const legacyIndex = `<script>(() => { document.documentElement.lang = 'zh-CN'; })();</script>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2" media="print" onload="this.media='all'" />`;
    expect(scanInlineRisks(legacyIndex).sort()).toEqual(['inline-handler:onload', 'inline-script']);
  });

  it('property_real_index_html_keeps_zero_inline_script_and_zero_inline_handler', () => {
    expect(scanInlineRisks(readSource('index.html'))).toEqual([]);
    expect(readSource('index.html')).toContain('/theme-preload.js');
  });

  it('counterexample_auth_modal_closes_when_scope_change_remounts_modal', () => {
    const appSource = readSource('src/App.tsx');
    const compact = appSource.replace(/\s+/g, '');
    // 弹窗按认证世代重挂载时，成功回调必须同时写入用户缓存并关闭弹窗
    expect(compact).toContain('key={authScope}');
    expect(compact).toContain('onSuccess={(user)=>{actions.setUserCache(user);setAuthOpen(false);}}');
  });

  it('counterexample_release_health_uses_exit_code_instead_of_process_exit', () => {
    const source = readSource('scripts/release-health.mjs');
    expect(source).not.toContain('process.exit(1)');
    expect(source).toContain('process.exitCode = 1');
  });

  it('property_totp_vault_error_mapping_is_stable_across_error_inputs', () => {
    const cases: Array<{ input: unknown; expected: string }> = [
      { input: new RangeError('TOTP_VAULT_LIMIT'), expected: 'limit' },
      { input: new Error('Unauthorized'), expected: 'message' },
      { input: new Error(''), expected: 'unknown' },
      { input: new DOMException('Fixture quota exceeded', 'QuotaExceededError'), expected: 'quota' },
      { input: { name: 'QuotaExceededError' }, expected: 'quota' },
      { input: 'boom', expected: 'unknown' },
      { input: null, expected: 'unknown' },
      { input: undefined, expected: 'unknown' },
    ];
    for (const item of cases) {
      expect(classifyTotpVaultError(item.input)).toBe(item.expected);
    }
    const random = createPrng(9331);
    for (let index = 0; index < 100; index++) {
      const withName = random() > 0.5;
      const input = withName
        ? { name: random() > 0.5 ? 'QuotaExceededError' : 'TypeError', message: `m-${index}` }
        : new Error(random() > 0.3 ? `m-${index}` : '');
      const kind = classifyTotpVaultError(input);
      const expected =
        withName && (input as { name: string }).name === 'QuotaExceededError'
          ? 'quota'
          : input instanceof Error && input.message
            ? 'message'
            : 'unknown';
      expect(kind).toBe(expected);
    }
  });

  it('counterexample_totp_quota_exceeded_shows_localized_save_failed', () => {
    expect(classifyTotpVaultError(new DOMException('Fixture quota exceeded', 'QuotaExceededError'))).toBe(
      'quota'
    );
    expect(readSource('src/features/totp/TwoFactorPage.tsx')).toContain('classifyTotpVaultError');
  });
});
