import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';

const ROOT = process.cwd();
const CJK_RE = /[\u4e00-\u9fff]/;

function findJsxOpenTags(src: string, tagName: string): string[] {
  const results: string[] = [];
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
        braceDepth++;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      } else if (ch === '>' && braceDepth === 0) {
        results.push(src.slice(idx, i + 1));
        break;
      }
      i++;
    }
  }
  return results;
}

describe('Wave 59 — 5-language error localization & workbench form a11y', () => {
  const newErrorSamples = [
    '两步验证连续错误已达上限，已临时锁定 300 秒',
    'TOTP 密钥格式非法或熵长度不足，请重新生成绑定密钥',
    '已开启两步验证，请勿重复覆盖',
    '当前动态验证码不正确，无法关闭 2FA',
    '管理员账号不存在',
    '当前网络 IP 已被列入平台安全黑名单，禁止发起密码重置',
    '当前网络 IP 已被列入平台安全黑名单，禁止执行登录或注册',
    '当前网络 IP 已被列入平台安全黑名单，禁止完成登录',
    '该账号已被列入平台黑名单，禁止重置密码',
    '该账号已被平台拉黑限制登录',
    '该邮箱已被列入平台黑名单，禁止登录',
    '验证码不正确，请核对后重试',
    '该验证码已被使用，请重新获取',
    '请先登录后再修改密码',
    '当前密码输入不正确',
    '不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码',
    'OAuth 回调请求必须命中当前站点已配置的回调基础域名',
    '授权登录状态已过期、无效或跨站不匹配，请返回本站重新发起登录',
    '第三方登录票据无效、已使用或已过期，请重新登录',
    '独立域名格式无效，请填写如 shop.yourdomain.com 的合法域名（不含协议与路径）',
    '您当前的代理等级暂不支持绑定独立域名，请先升级代理等级',
    '该独立域名已被其他分站绑定',
    '未找到该绑定域名记录',
    '仅已激活生效的域名可设为分站主域名，请先完成 DNS 验证与平台授权',
    '该域名已被吊销，请使用批准授权操作重新核验激活，不可直接同步覆盖状态',
    '该域名已被吊销，请使用批准授权操作重新核验激活，不可直接修改到期时间',
    '指定的换新上游货源编号无效',
    '仅支持已付款且完成交付的关联原订单换新',
    '该拼团已过截止时间，请重新开团',
  ];

  it('[W59-1] localizes all 29 auth/2FA/OAuth/domain/replacement/group-buy errors across 5 locales with zero CJK leakage in en/ko', () => {
    for (const msg of newErrorSamples) {
      const zhCN = translateApiErrorMessage(msg, undefined, 'zh-CN');
      const zhTW = translateApiErrorMessage(msg, undefined, 'zh-TW');
      const en = translateApiErrorMessage(msg, undefined, 'en');
      const ja = translateApiErrorMessage(msg, undefined, 'ja');
      const ko = translateApiErrorMessage(msg, undefined, 'ko');

      expect(zhCN.length).toBeGreaterThan(0);
      expect(zhTW.length).toBeGreaterThan(0);
      expect(en, `en should translate: ${msg}`).not.toBe(msg);
      expect(en, `en should not contain CJK: ${msg}`).not.toMatch(CJK_RE);
      expect(ja, `ja should translate: ${msg}`).not.toBe(msg);
      expect(ko, `ko should translate: ${msg}`).not.toBe(msg);
      expect(ko, `ko should not contain CJK: ${msg}`).not.toMatch(CJK_RE);
    }

    // 动态锁定秒数参数在 5 个语种下均保留
    const lockoutMsg = '两步验证连续错误已达上限，已临时锁定 300 秒';
    for (const loc of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const) {
      expect(translateApiErrorMessage(lockoutMsg, undefined, loc)).toContain('300');
    }
  });

  it('[W59-2] enforces explicit aria-label on hardened workbench & modal form controls', () => {
    const targets: Array<{ file: string; tags: Array<'select' | 'textarea'>; minAriaLabels: number }> = [
      { file: 'src/components/CardVaultModal.tsx', tags: ['select', 'textarea'], minAriaLabels: 2 },
      { file: 'src/features/admin/AdminAuditTab.tsx', tags: ['select'], minAriaLabels: 2 },
      { file: 'src/features/admin/AdminOrdersTab.tsx', tags: ['select'], minAriaLabels: 2 },
      { file: 'src/features/admin/AdminProductsTab.tsx', tags: ['select'], minAriaLabels: 1 },
      { file: 'src/features/admin/AdminOrderDetailDrawer.tsx', tags: ['textarea'], minAriaLabels: 1 },
    ];

    for (const target of targets) {
      const src = readFileSync(join(ROOT, target.file), 'utf8');
      let labeledCount = 0;
      for (const tag of target.tags) {
        const openTags = findJsxOpenTags(src, tag);
        expect(openTags.length, `${target.file} should contain <${tag}>`).toBeGreaterThan(0);
        for (const raw of openTags) {
          expect(raw, `<${tag}> in ${target.file} must have aria-label`).toMatch(/\baria-label=/);
          labeledCount++;
        }
      }
      expect(labeledCount).toBeGreaterThanOrEqual(target.minAriaLabels);
    }

    // 同时校验 AdminOrderDetailDrawer 中的人工备注 <input> 带有 aria-label
    const drawerSrc = readFileSync(join(ROOT, 'src/features/admin/AdminOrderDetailDrawer.tsx'), 'utf8');
    expect(drawerSrc).toContain('aria-label={rf.ordManualNotePlaceholder}');
  });
});
