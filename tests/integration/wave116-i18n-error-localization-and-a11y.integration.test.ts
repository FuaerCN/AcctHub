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

describe('Wave 116：全仓 20 大业务域 + worker/infra 全量 Errors.* 5 语种 100% 映射清零与跨工作台表单无障碍加固', () => {
  it('[W116-1] worker/domains 全量 20 个业务域 + worker/infra + shared 全量 Errors.*（含动态插值）在 5 语种零未映射、零中文泄露', () => {
    const files = [
      ...walkFiles(path.resolve(process.cwd(), 'worker'), '.ts'),
      ...walkFiles(path.resolve(process.cwd(), 'shared'), '.ts'),
    ];
    const unmapped: string[] = [];

    for (const file of files) {
      if (file.includes('shared/constants/error-') || file.includes('worker/db/seeds/')) continue;
      const text = fs.readFileSync(file, 'utf8');
      const errRe = /Errors\.[a-zA-Z0-9_]+\(\s*(['"`])([\s\S]*?)\1/g;
      for (const m of text.matchAll(errRe)) {
        const raw = m[2].trim();
        if (!/[\u4e00-\u9fff]/.test(raw) || raw.includes('\n')) continue;
        const sample = raw.replace(/\$\{([^}]+)\}/g, (_all, expr: string) =>
          /currency/i.test(expr)
            ? 'USD'
            : /email/i.test(expr)
              ? 'user@example.com'
              : /field\.label/i.test(expr)
                ? 'Account ID'
                : /label/i.test(expr)
                  ? file.includes('admin.saas.service.ts')
                    ? '免费二级域基座'
                    : '货源编号'
                  : '123'
        );
        const en = translateApiErrorMessage(sample, undefined, 'en', 400);
        const ko = translateApiErrorMessage(sample, undefined, 'ko', 400);
        const ja = translateApiErrorMessage(sample, undefined, 'ja', 400);
        if (/[\u4e00-\u9fff]/.test(en) || /[\u4e00-\u9fff]/.test(ko) || en === sample || ja === sample) {
          unmapped.push(`${path.relative(process.cwd(), file)}: ${raw}`);
        }
      }
    }

    expect(unmapped).toEqual([]);
  });

  it('[W116-2] 管理端/AI/初始化/上游回调/Webhook/SSRF/邮件参数化错误在 5 语种精准本地化并保留动态令牌', () => {
    const cases: Array<{ zh: string; mustContain?: string[] }> = [
      {
        zh: '该一级大类下仍有关联的 4 个二级分类，请先迁移或删除子分类后再操作',
        mustContain: ['4'],
      },
      {
        zh: '当前仍有 7 个代理分站绑定在此等级下，请先调整这些代理的等级后再删除',
        mustContain: ['7'],
      },
      { zh: '主站已存在同名优惠券码「NEWYEAR99」', mustContain: ['NEWYEAR99'] },
      {
        zh: '免费二级域基座格式无效，请填写合法的独立域名（如 edge.yourdomain.com）',
        mustContain: ['edge.yourdomain.com'],
      },
      { zh: 'Anthropic 接口异常 (HTTP 529)', mustContain: ['Anthropic', '529'] },
      { zh: '重试采购失败：upstream quota exceeded', mustContain: ['upstream quota exceeded'] },
      { zh: '请提供有效的货源编号' },
      {
        zh: '订单当前状态为 refunded，不允许外部回调覆写交付',
        mustContain: ['refunded'],
      },
      { zh: '安全拦截：禁止访问云厂商元数据、DNS 重绑定域名或内部私有地址' },
      { zh: '系统已完成初始化并永久锁定安装向导，请直接登录管理员账号' },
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

  it('[W116-3] 代理开通收银台、提现、工单回复、SKU 选品改价、邮件配置与 OAuth 表单输入控件 100% 补齐无障碍 aria-label', () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

    const tierModal = read('src/features/agent/AgentTierPayModal.tsx');
    expect(tierModal).toContain('aria-label={ag.payModalBrandLabel}');
    expect(tierModal).toContain('aria-label={ag.payModalSlugLabel}');

    const ticketsTab = read('src/features/agent/AgentTicketsTab.tsx');
    expect(ticketsTab).toContain('aria-label={ag.atkReplyPlaceholder}');

    const withdrawal = read('src/features/agent/AgentWithdrawalSection.tsx');
    expect(withdrawal).toContain('aria-label={ag.ovWdAmountLabel}');
    expect(withdrawal).toContain('aria-label={ag.ovWdRemarkLabel}');

    const batchBar = read('src/features/agent/pricing/AgentPricingBatchBar.tsx');
    expect(batchBar).toContain('aria-label={ap.batchSearchPlaceholder}');

    const skuTable = read('src/features/agent/pricing/AgentPricingSkuTable.tsx');
    expect(skuTable).toMatch(
      /aria-label=\{`\$\{p\.title\} \$\{s\.spec_name\} \$\{ap\.prodColRetailPrice\}`\}/
    );

    const overrideDrawer = read('src/features/agent/pricing/AgentContentOverrideDrawer.tsx');
    expect(overrideDrawer).toContain('aria-label={ap.ovFieldTitleLabel}');
    expect(overrideDrawer).toContain('aria-label={ap.ovFieldSubtitleLabel}');
    expect(overrideDrawer).toContain('aria-label={ap.ovFieldRiskLabel}');

    const mailPanel = read('src/features/mail/MailConfigPanel.tsx');
    expect(mailPanel).toContain('aria-label={mt.fromNameLabel}');
    expect(mailPanel).toContain('aria-label={mt.fromEmailLabel}');
    expect(mailPanel).toContain('aria-label={mt.replyToLabel}');
    expect(mailPanel).toContain('aria-label={mt.footerNoteLabel}');
    expect(mailPanel).toContain('aria-label={mt.testEmailPh}');

    const oauthPanel = read('src/features/oauth/OAuthConfigPanel.tsx');
    expect(oauthPanel).toContain('aria-label={oa.callbackBaseLabel}');
    expect(oauthPanel).toMatch(/aria-label=\{`\$\{meta\.title\} \$\{oa\.callbackUrlLabel\}`\}/);
    expect(oauthPanel).toMatch(/aria-label=\{`\$\{meta\.title\} \$\{oa\.clientIdLabel\}`\}/);
    expect(oauthPanel).toMatch(/aria-label=\{`\$\{meta\.title\} \$\{oa\.clientSecretLabel\}`\}/);
  });
});
