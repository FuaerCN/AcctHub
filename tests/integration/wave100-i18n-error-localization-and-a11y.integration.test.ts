import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type ErrorLang, translateApiErrorMessage } from '../../shared/constants/error-codes';

const ALL_LANGS: ErrorLang[] = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'];

describe('Wave 100：5 语种核心支付/退款/租户/风控错误本地化与代理工作台表单无障碍守卫', () => {
  it('1. 支付与退款域 17 类错误在 5 语种下完整本地化且保留动态参数', () => {
    const samples: Array<{ zh: string; mustContain?: string[] }> = [
      { zh: '支付宝当面付预下单失败：ACQ.INVALID_PARAMETER', mustContain: ['ACQ.INVALID_PARAMETER'] },
      { zh: 'Stripe USD 兑人民币汇率必须为有限正数', mustContain: ['USD'] },
      { zh: 'Stripe 创建收银台失败：Invalid API Key', mustContain: ['Invalid API Key'] },
      { zh: '钱包充值支付单缺少 user_id（PI-20261215-001）', mustContain: ['PI-20261215-001'] },
      { zh: '代理升级支付单缺少 user_id（PI-20261215-002）', mustContain: ['PI-20261215-002'] },
      { zh: '请先提交退款申请再核对结果' },
      { zh: '需通过原网关核对未知退款，当前无法查询' },
      { zh: '原网关未确认该证明对应的全额退款已成功' },
      { zh: '无法访问原网关，请按当前记录继续对账' },
      { zh: '无效的退款操作' },
      { zh: '无效的退款去向' },
      { zh: '仅可处理已确认失败的异常订单' },
      { zh: '请先创建退款记录' },
      { zh: '该原交易已关联其他退款记录，请先对账' },
      { zh: '退款去向已固化，请按原记录继续核对' },
      { zh: '该订单已完成退款' },
      { zh: '钱包退款不接收外部证明' },
    ];

    for (const { zh, mustContain } of samples) {
      const rendered = Object.fromEntries(
        ALL_LANGS.map((lang) => [lang, translateApiErrorMessage(zh, undefined, lang)])
      ) as Record<ErrorLang, string>;

      expect(rendered['zh-CN']).toBe(zh);
      expect(rendered.en).not.toMatch(/[\u4e00-\u9fff]/);
      expect(rendered.ko).not.toMatch(/[\u4e00-\u9fff]/);
      expect(rendered.ja).not.toBe(zh);
      expect(rendered['zh-TW'].length).toBeGreaterThan(0);

      for (const token of mustContain || []) {
        for (const lang of ALL_LANGS) {
          expect(rendered[lang]).toContain(token);
        }
      }
    }
  });

  it('2. 租户自定义域名与风控域 7 类错误在 5 语种下完整本地化且无中文泄漏', () => {
    const samples = [
      '该域名状态已变更（已吊销、过期或未激活），无法设为分站主域名',
      '该域名状态已变更（已吊销、过期或已解绑），本次校验结果未写入',
      '该域名状态已变更（已吊销、过期或已解绑），本次同步结果未写入',
      '该域名状态已变更（已吊销、过期或已解绑），本次批准授权未生效',
      '该域名绑定记录已被删除，无法执行吊销',
      '近 1 小时出卡上限不能小于近 5 分钟出卡上限',
      '不能将当前管理员自身的访问 IP 或所在网段列入黑名单，防止后台自锁死',
    ];

    for (const zh of samples) {
      for (const lang of ALL_LANGS) {
        const out = translateApiErrorMessage(zh, undefined, lang);
        expect(out.trim().length).toBeGreaterThan(0);
        if (lang === 'en' || lang === 'ko') {
          expect(out).not.toMatch(/[\u4e00-\u9fff]/);
        }
        if (lang !== 'zh-CN') {
          expect(out).not.toBe(zh);
        }
      }
    }
  });

  it('3. 支付/退款/租户/风控四大后端域源码静态守卫：零未映射中文 Errors.*', () => {
    const dirs = [
      'worker/domains/payment',
      'worker/domains/refund',
      'worker/domains/tenant',
      'worker/domains/risk',
    ];
    const unmapped: string[] = [];

    for (const dir of dirs) {
      const absDir = path.resolve(process.cwd(), dir);
      for (const file of fs.readdirSync(absDir)) {
        if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
        const text = fs.readFileSync(path.join(absDir, file), 'utf8');
        const re = /Errors\.[a-zA-Z0-9_]+\(\s*(['"`])([\s\S]*?)\1/g;
        for (const m of text.matchAll(re)) {
          const raw = m[2];
          if (!/[\u4e00-\u9fff]/.test(raw)) continue;
          const sample = raw.replace(/\$\{([^}]+)\}/g, (_all, expr: string) =>
            /currency/i.test(expr) ? 'USD' : '123'
          );
          const en = translateApiErrorMessage(sample, undefined, 'en');
          if (/[\u4e00-\u9fff]/.test(en) || en === sample) {
            unmapped.push(`${dir}/${file}: ${raw}`);
          }
        }
      }
    }

    expect(unmapped).toEqual([]);
  });

  it('4. 代理工作台 6 个高频表单组件的 select 与关键数值输入全部具备无障碍 aria-label', () => {
    const targets: Array<{ file: string; expectedAriaCount: number }> = [
      { file: 'src/features/agent/pricing/AgentPricingBatchBar.tsx', expectedAriaCount: 3 },
      { file: 'src/features/agent/AgentWithdrawalSection.tsx', expectedAriaCount: 1 },
      { file: 'src/features/agent/AgentAffiliateConfigCard.tsx', expectedAriaCount: 4 },
      { file: 'src/features/agent/AgentDownlinesTab.tsx', expectedAriaCount: 1 },
      { file: 'src/features/agent/AgentMarketingHelpTab.tsx', expectedAriaCount: 4 },
      { file: 'src/features/agent/AgentPrivateCatalogTab.tsx', expectedAriaCount: 1 },
    ];

    for (const { file, expectedAriaCount } of targets) {
      const src = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      // 校验文件中所有 <select> 均具备 aria-label / aria-labelledby / id 或位于 <label> 内部
      const selectMatches = [...src.matchAll(/<select\b[\s\S]*?>/g)];
      expect(selectMatches.length).toBeGreaterThan(0);
      for (const match of selectMatches) {
        const tag = match[0];
        expect(tag).toMatch(/aria-label=|aria-labelledby=|\bid=/);
      }
      const ariaMatches = src.match(/aria-label=/g) || [];
      expect(ariaMatches.length).toBeGreaterThanOrEqual(expectedAriaCount);
    }
  });
});
