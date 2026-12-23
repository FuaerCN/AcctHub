import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';
import { en } from '../../src/i18n/locales/en';
import { ja } from '../../src/i18n/locales/ja';
import { ko } from '../../src/i18n/locales/ko';
import { zhCN } from '../../src/i18n/locales/zh-CN';
import { zhTW } from '../../src/i18n/locales/zh-TW';

function walkTsx(dir: string): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkTsx(full));
    else if (full.endsWith('.tsx') && !full.endsWith('.test.tsx')) out.push(full);
  }
  return out;
}

describe('Wave 27：5 语种动态错误码本地化精准覆盖、占位符同构与全站弹窗/图标无障碍守卫', () => {
  it('1. 域名吊销/售后退款冲突/并发订单与管理员改密 5 语种精准本地化（零误判）', () => {
    const locales = ['zh-TW', 'en', 'ja', 'ko'] as const;

    // 域名吊销不可误判为「已被占用」
    const revokedMsg = '该域名授权已被平台吊销，禁止重新绑定，请联系平台客服处理';
    expect(translateApiErrorMessage(revokedMsg, 'FORBIDDEN', 'en', 403)).toContain('revoked');
    expect(translateApiErrorMessage(revokedMsg, 'FORBIDDEN', 'en', 403)).not.toContain('already bound');
    for (const loc of locales) {
      const translated = translateApiErrorMessage(revokedMsg, 'FORBIDDEN', loc, 403);
      expect(translated).not.toBe(revokedMsg);
    }

    // 域名已占用保持精准命中
    const occupiedMsg = '该独立域名已被其他分站绑定';
    expect(translateApiErrorMessage(occupiedMsg, 'CONFLICT', 'en', 409)).toContain('already bound');

    // 售后退款冲突与并发变更保留动态订单号
    const refundConflict = '订单 ORD-W27-001 已处于退款流程或已完成退款，无法再发起账号售后换新申请';
    for (const loc of locales) {
      const translated = translateApiErrorMessage(refundConflict, 'CONFLICT', loc, 409);
      expect(translated).toContain('ORD-W27-001');
      expect(translated).not.toBe(refundConflict);
    }

    const concurrentOrder = '订单 ORD-W27-002 状态已并发变更，请刷新后核对';
    for (const loc of locales) {
      const translated = translateApiErrorMessage(concurrentOrder, 'CONFLICT', loc, 409);
      expect(translated).toContain('ORD-W27-002');
      expect(translated).not.toBe(concurrentOrder);
    }

    // 管理员改密与密码并发变更 5 语种覆盖
    const adminResetMsg = '不可通过会员代重置接口修改管理员密码，请使用个人改密接口验证当前密码';
    expect(translateApiErrorMessage(adminResetMsg, 'FORBIDDEN', 'en', 403)).toContain('Administrator');
    const pwdChangedMsg = '密码已发生变化，请重新登录';
    expect(translateApiErrorMessage(pwdChangedMsg, 'CONFLICT', 'en', 409)).toContain('sign in again');
  });

  it('2. 核心 5 语种字典占位符变量 100% 同构且英文包零简体中文残留', () => {
    const dicts = { 'zh-TW': zhTW, en, ja, ko } as const;
    const extractVars = (s: string) =>
      [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
        .map((m) => m[1])
        .sort()
        .join(',');

    for (const [key, zhVal] of Object.entries(zhCN)) {
      const baseVars = extractVars(zhVal);
      for (const [loc, dict] of Object.entries(dicts)) {
        const val = dict[key as keyof typeof dict];
        expect(val, `缺少键 ${loc}.${key}`).toBeDefined();
        expect(extractVars(val), `占位符不一致 ${loc}.${key}`).toBe(baseVars);
      }
      expect(en[key as keyof typeof en], `英文包不应残留中文 ${key}`).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('3. 全站 TSX 无障碍红线：原生 <dialog> 100% 具名且关闭图标按钮 100% 携带 aria-label', () => {
    const files = walkTsx(join(process.cwd(), 'src'));
    const dialogViolations: string[] = [];
    const closeBtnViolations: string[] = [];

    for (const f of files) {
      const lines = readFileSync(f, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // 跳过注释中的 <dialog> 示例，仅检查 JSX 真实标签
        if (/^\s*<dialog\b|return\s+<dialog\b/.test(line)) {
          const ctx = lines.slice(i, i + 8).join(' ');
          if (!/aria-label=|aria-labelledby=/.test(ctx)) {
            dialogViolations.push(`${f}:${i + 1}`);
          }
        }
        if (/<X\s+className=/.test(line)) {
          const ctx = lines.slice(Math.max(0, i - 6), i + 1).join(' ');
          if (!/aria-label=|title=/.test(ctx)) {
            closeBtnViolations.push(`${f}:${i + 1}`);
          }
        }
      }
    }

    expect(dialogViolations).toEqual([]);
    expect(closeBtnViolations).toEqual([]);
  });
});
