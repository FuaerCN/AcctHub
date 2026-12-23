import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';

const ROOT = process.cwd();
const CJK_RE = /[\u4e00-\u9fff]/;

function findJsxOpenTags(src: string, tagName: string): Array<{ tag: string; before: string }> {
  const results: Array<{ tag: string; before: string }> = [];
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
        results.push({
          tag: src.slice(idx, i + 1),
          before: src.slice(Math.max(0, idx - 160), idx),
        });
        break;
      }
      i++;
    }
  }
  return results;
}

describe('Wave 67 — 5-language security/risk/upstream/mail error localization & workbench input a11y', () => {
  const securityAndRiskErrors = [
    '人机验证校验失败：缺少有效的 Turnstile 凭证',
    '人机验证服务暂不可用，请刷新重试',
    '人机验证未通过，请重新完成安全校验',
    'IP_BLACKLISTED: 当前请求 IP 已被列入平台安全黑名单',
    'IP 或 CIDR 网段不能为空',
    'CIDR 网段格式无效（仅允许包含一个斜杠）',
    'CIDR 掩码位数必须为有效整数',
    'IPv4 CIDR 掩码位数须在 /8 至 /32 之间（禁止过宽网段全站误封）',
    '禁止将本地回环或 0.0.0.0 保留网段列入黑名单',
    'IPv6 CIDR 掩码位数须在 /16 至 /128 之间（禁止过宽网段全站误封）',
    '禁止将 IPv6 未指定或本地回环地址列入黑名单',
    '请输入合法的 IPv4 / IPv6 地址或 CIDR 网段',
    '禁止将本地回环或 0.0.0.0 地址列入黑名单',
    'MAINTENANCE_MODE: 站点正在紧急安全维护中，暂时停止接收新批采订单',
    'EMERGENCY_HOLD: 平台当前处于紧急暂停自动发卡模式，暂不执行 API 自动出卡',
    'RISK_BLOCKED: 批采订单金额异常，已触发防 0 元购熔断拦截',
    'RISK_BLOCKED: 订单价格异常击穿风控成本保护线，已拦截',
    'RATE_CIRCUIT_OPEN: 全站出卡速率触及安全熔断阀，请稍后重试',
    'UPSTREAM_CAP_REACHED: 今日上游自动采购额度已达安全上限',
    '该上游货源未配置独立 Webhook/API Secret 签名密钥，已拒绝异步回调',
    '回调请求头时间戳与正文时间戳不一致（疑似防重放绕过拦截）',
    '回调时间戳已过期或格式非法（防重放拦截）',
    '缺少回调签名 (sign / X-Webhook-Signature)',
    '回调携带多个不一致的签名字段，已拦截',
    '回调签名校验失败',
    '上游源不存在',
    '未匹配到对应的上游采购订单',
    '上游回调单号与已绑定采购单号不一致，已拦截防错配交付',
    '上游回调商户单号与已绑定采购幂等单号不一致，已拦截防错配交付',
    '当前站点未开启邮箱发信',
    '当前站点已关闭到货邮件',
    '请先填写发件人邮箱地址 (From Email)',
    '请先填写 Mailgun 发信域名',
    '请先填写自定义发信网关 URL',
    '未启用自动发信或订单尚未交付',
    '代理拿货折扣必须在 0.10 – 1.00 之间',
  ];

  it('[W67-1] localizes all 36 Turnstile/risk/CIDR/upstream/mail/discount errors across 5 locales with zero CJK leakage in en/ko', () => {
    for (const msg of securityAndRiskErrors) {
      const zhCN = translateApiErrorMessage(msg, undefined, 'zh-CN');
      const zhTW = translateApiErrorMessage(msg, undefined, 'zh-TW');
      const en = translateApiErrorMessage(msg, undefined, 'en');
      const ja = translateApiErrorMessage(msg, undefined, 'ja');
      const ko = translateApiErrorMessage(msg, undefined, 'ko');

      expect(zhCN.length).toBeGreaterThan(0);
      expect(zhTW.length).toBeGreaterThan(0);
      expect(en, `en should translate: ${msg}`).not.toBe(msg);
      expect(en, `en should not leak CJK: ${msg}`).not.toMatch(CJK_RE);
      expect(ja, `ja should translate: ${msg}`).not.toBe(msg);
      expect(ko, `ko should translate: ${msg}`).not.toBe(msg);
      expect(ko, `ko should not leak CJK: ${msg}`).not.toMatch(CJK_RE);
    }
  });

  it('[W67-2] ensures every visible <input> in the 7 audited account & admin views exposes an accessible name', () => {
    const targetFiles = [
      'src/features/account/AccountAffiliateTab.tsx',
      'src/features/account/AccountTicketDetail.tsx',
      'src/features/admin/Admin2FaPanel.tsx',
      'src/features/admin/AdminAuditTab.tsx',
      'src/features/admin/AdminOrdersTab.tsx',
      'src/features/admin/AdminProductsTab.tsx',
      'src/features/admin/AdminRiskControlTab.tsx',
    ];

    for (const rel of targetFiles) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      const inputs = findJsxOpenTags(src, 'input');
      expect(inputs.length, `${rel} should contain <input> elements`).toBeGreaterThan(0);
      for (const { tag, before } of inputs) {
        if (/type=["'](?:hidden|file)["']/.test(tag)) continue;
        const hasAriaOrId = /\b(?:aria-label|aria-labelledby|id)=/.test(tag);
        const insideLabel = /<label\b[^>]*>[^<]*$/.test(before) || /<label\b/.test(before.slice(-120));
        expect(hasAriaOrId || insideLabel, `${rel} input missing accessible label: ${tag}`).toBe(true);
      }
    }
  });
});
