import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';

describe('Wave 92: 退款/支付/代理结算 5 语种错误映射覆盖、多语种字典对称性与表单/富文本无障碍加固', () => {
  it('[W92-1] 16 条高频退款结算、生产沙盒禁令与代理升级静态错误在 5 语种均精准本地化，零中文泄露', () => {
    const samples = [
      '退款进度已变化，或账户无法记账，请刷新后核对',
      '退款证明编号已用于其他订单',
      '请选择有效的全站退款模式',
      '订单金额无效',
      '该订单需退回原钱包',
      '仅已确认失败的会员在线订单可执行钱包补偿',
      '未找到与订单匹配的已收款原交易，需先核对支付记录',
      '退款证明必须匹配原交易、退款金额和币种，并提供唯一凭据编号',
      '仅已付款订单可退款，待支付、过期、处理中及已退款订单需先核对状态',
      '当前生产环境已关闭内置演示收银台，请启用真实支付插件或使用站内余额支付',
      '生产环境已关闭沙盒测试余额加款接口',
      '生产环境已禁用本地沙盒模拟支付回调',
      '代理等级已变更，请重新选择要升级的等级',
      '您的代理等级状态正在变更中，请勿并发重复提交',
      '未找到该分站私有商品',
      '总管理员账号不可购买或升级代理身份，请在「运营总控后台」统一管理。',
    ];

    for (const zh of samples) {
      for (const locale of ['zh-TW', 'en', 'ja', 'ko'] as const) {
        const translated = translateApiErrorMessage(zh, undefined, locale, 400);
        expect(translated).not.toBe(zh);
        expect(translated.length).toBeGreaterThan(4);
        if (locale === 'en') {
          expect(/[\u4e00-\u9fff]/.test(translated)).toBe(false);
        }
      }
    }
  });

  it('[W92-2] 10 条动态参数化支付/欠款提现/履约错误在 5 语种完整保留动态参数且无中文泄露', () => {
    const cases: Array<{ zh: string; mustContain: string[] }> = [
      {
        zh: '您的平台钱包余额仍不足以支付拿货底价 ¥128.50，请先充值后再试',
        mustContain: ['128.50'],
      },
      {
        zh: '订单 ORD202612150001 当前状态为 refunded，无法进入履约',
        mustContain: ['ORD202612150001', 'refunded'],
      },
      {
        zh: 'Stripe USD 兑人民币汇率必须为有限正数',
        mustContain: ['USD'],
      },
      {
        zh: 'Stripe 收银台异常重定向 HTTP 302',
        mustContain: ['302'],
      },
      {
        zh: '支付宝当面付网关异常重定向 HTTP 301',
        mustContain: ['301'],
      },
      {
        zh: '当前存在 ¥45.00 历史退款分润欠款需优先抵扣，扣除欠款后最大可提现余额为 ¥155.00',
        mustContain: ['45.00', '155.00'],
      },
      {
        zh: '您当前已达成或超越「旗舰代理」，无需重复购买。',
        mustContain: ['旗舰代理'],
      },
      {
        zh: '单次最多导入 500 条自有卡密',
        mustContain: ['500'],
      },
      {
        zh: '交付凭证行数（2）少于订单购买件数（5）',
        mustContain: ['2', '5'],
      },
      {
        zh: '交付凭证行数（8）超过订单购买件数（5）',
        mustContain: ['8', '5'],
      },
    ];

    for (const c of cases) {
      for (const locale of ['zh-TW', 'en', 'ja', 'ko'] as const) {
        const translated = translateApiErrorMessage(c.zh, undefined, locale, 400);
        expect(translated).not.toBe(c.zh);
        for (const token of c.mustContain) {
          expect(translated).toContain(token);
        }
        if (locale === 'en' && !c.mustContain.some((t) => /[\u4e00-\u9fff]/.test(t))) {
          expect(/[\u4e00-\u9fff]/.test(translated)).toBe(false);
        }
      }
    }
  });

  it('[W92-3] 全量 src/i18n 命名空间 5 语种键位严格对称且英文包零中文字符泄露', async () => {
    const root = process.cwd();
    const nsBase = resolve(root, 'src/i18n/namespaces');
    const dirs = [
      resolve(root, 'src/i18n/locales'),
      ...readdirSync(nsBase)
        .map((d) => join(nsBase, d))
        .filter((p) => statSync(p).isDirectory()),
    ];

    const locales = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'] as const;
    for (const dir of dirs) {
      const dicts: Partial<Record<(typeof locales)[number], Record<string, string>>> = {};
      for (const loc of locales) {
        const file = join(dir, `${loc}.ts`);
        if (!existsSync(file)) continue;
        const mod = (await import(file)) as Record<string, unknown>;
        const found = Object.values(mod).find(
          (v): v is Record<string, string> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
        );
        if (found) dicts[loc] = found;
      }
      const base = dicts['zh-CN'];
      if (!base) continue;
      const baseKeys = Object.keys(base).sort();
      for (const loc of ['zh-TW', 'en', 'ja', 'ko'] as const) {
        const cur = dicts[loc];
        expect(cur, `${dir} missing locale ${loc}`).toBeDefined();
        if (!cur) continue;
        expect(Object.keys(cur).sort(), `${dir} key drift in ${loc}`).toEqual(baseKeys);
        if (loc === 'en') {
          for (const [k, v] of Object.entries(cur)) {
            expect(/[\u4e00-\u9fff]/.test(String(v)), `${dir} [en].${k} leaks CJK`).toBe(false);
          }
        }
      }
    }
  });

  it('[W92-4] SmartSearchModal / 富文本编辑器 / 代理工作台 / 邮件模板 / 下级弹窗表单控件补齐 aria-label 与装饰图标 aria-hidden', () => {
    const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8');

    const smartSearch = read('src/components/SmartSearchModal.tsx');
    expect(smartSearch).toContain('<X className="w-4 h-4" aria-hidden="true" />');
    expect(smartSearch).toContain(
      `<ArrowRight className="w-4 h-4" style={{ color: 'var(--accent)' }} aria-hidden="true" />`
    );

    const richEditor = read('src/components/editor/RichTextEditor.tsx');
    expect(richEditor).toContain('aria-label={ui.editorSourcePh}');

    const richMedia = read('src/components/editor/RichTextMediaBars.tsx');
    expect(richMedia).toContain('aria-label={ui.editorImgUrlPh}');
    expect(richMedia).toContain('aria-label={ui.editorImgCaptionPh}');
    expect(richMedia).toContain('aria-label={ui.editorLinkTextPh}');
    expect(richMedia).toContain('aria-label={ui.editorLinkUrlPh}');

    const agentApi = read('src/features/agent/AgentApiTab.tsx');
    expect(agentApi).toContain('aria-label={ag.apiWhitelistTitle}');
    expect(agentApi).toContain(
      `<Shield className="w-4 h-4" style={{ color: 'var(--accent)' }} aria-hidden="true" />`
    );

    const agentPriv = read('src/features/agent/AgentPrivateCatalogTab.tsx');
    expect(agentPriv).toContain('aria-label={ss.privCardsInputPlaceholder}');
    expect(agentPriv).toContain(
      `<Repeat className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} aria-hidden="true" />`
    );

    const mailCfg = read('src/features/mail/MailConfigPanel.tsx');
    expect(mailCfg).toContain('aria-label={rf.mailTplSubjectLabel}');
    expect(mailCfg).toContain('aria-label={rf.mailTplBodyLabel}');

    const noticePop = read('src/features/admin-notice/NoticeDownlinesPopupCard.tsx');
    expect(noticePop).toContain('aria-label={an.downlinePopupSwitchLabel}');
    expect(noticePop).toContain('aria-label={an.downlinePopupFreqLabel}');
    expect(noticePop).toContain('aria-label={an.downlinePopupTitleLabel}');
    expect(noticePop).toContain('<Save className="w-3.5 h-3.5" aria-hidden="true" />');
  });
});
