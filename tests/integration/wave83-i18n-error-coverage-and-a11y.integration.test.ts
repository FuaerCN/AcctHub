import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';

describe('Wave 83: 代理/提现/定价 5 语种错误映射覆盖与工作台/缺货通知无障碍加固', () => {
  it('[W83-1] 12 条高频代理入驻、提现、品牌配置与自有卡密错误在 5 语种均精准本地化，零中文泄露', () => {
    const samples = [
      'USDT-TRC20 提现地址格式无效（须为 T 开头的 34 位 TRON Base58 地址）',
      '收款账号或收款人姓名包含非法控制字符',
      '您的代理资格已被冻结，请联系平台客服处理',
      '您尚未开通认证代理分站',
      '不能在自己的分站为自己开通代理',
      '当前上级分站已被暂停服务，无法在此开通或升级代理',
      '当前站点暂未开放该代理等级，请联系站长配置。',
      '该网址前缀刚刚被其他店铺抢先注册，请换一个再试',
      '主题色格式无效，请使用如 #2D6A57 的 6 位十六进制颜色代码',
      '默认加价率必须为 0 – 200 之间的有效数字',
      '多规格商品必须指定具体的有效规格 ID，不支持通用 default 定价',
      '检测到内置演示样本卡密，请导入真实自有卡密',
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

  it('[W83-2] AgentStoreOrdersTab 与 AgentStoreMembersTab 补齐搜索框与状态下拉框 aria-label 并隐藏装饰图标', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/agent/AgentStoreOrdersMembersTabs.tsx'),
      'utf8'
    );
    expect(src).toContain('aria-label={rf.ordSearchPlaceholder}');
    expect(src).toContain('aria-label={rf.agentOrderColStatus}');
    expect(src).toContain('aria-label={rf.agentMemberSearchPh}');
    expect(src).toContain('<Search className="w-3.5 h-3.5" aria-hidden="true" />');
    expect(src).toContain('<Users className="w-6 h-6 mx-auto opacity-50" aria-hidden="true" />');
  });

  it('[W83-3] ProductRestockBox 补齐订阅成功 live region、邮箱 aria-invalid/aria-describedby 与装饰图标隐藏', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/storefront/ProductRestockBox.tsx'), 'utf8');
    expect(src).toContain('role="status"');
    expect(src).toContain('aria-live="polite"');
    expect(src).toContain('aria-invalid={Boolean(restockEmailErr)}');
    expect(src).toContain("aria-describedby={restockEmailErr ? 'restock-email-error' : undefined}");
    expect(src).toContain('id="restock-email-error"');
    expect(src).toContain('<BellRing className="w-4 h-4 shrink-0" aria-hidden="true" />');
  });

  it('[W83-4] OrdersPage 查单表单装饰性图标全部标记 aria-hidden=true', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/pages/OrdersPage.tsx'), 'utf8');
    expect(src).toContain('<Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />');
    expect(src).toContain('<ReceiptText className="w-4 h-4" aria-hidden="true" />');
    const searchIdx = src.indexOf('<Search');
    const lockIdx = src.indexOf('<Lock');
    expect(searchIdx).toBeGreaterThan(-1);
    expect(lockIdx).toBeGreaterThan(-1);
    expect(src.slice(searchIdx, searchIdx + 220)).toContain('aria-hidden="true"');
    expect(src.slice(lockIdx, lockIdx + 220)).toContain('aria-hidden="true"');
  });
});
