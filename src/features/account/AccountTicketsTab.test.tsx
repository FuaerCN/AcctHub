import { TICKET_CATEGORIES } from '@shared/constants/enums';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { accountEn } from '../../i18n/namespaces/account/en';
import { accountJa } from '../../i18n/namespaces/account/ja';
import { accountKo } from '../../i18n/namespaces/account/ko';
import { accountZhCN } from '../../i18n/namespaces/account/zh-CN';
import { accountZhTW } from '../../i18n/namespaces/account/zh-TW';
import { AccountTicketsTab } from './AccountTicketsTab';

vi.mock('react', async (load) => {
  const react = await load<typeof import('react')>();
  return {
    ...react,
    // 在静态渲染时默认展开新建工单表单以便校验分类下拉选项
    useState: (initial: unknown) => react.useState(initial === false ? true : initial),
  };
});

vi.mock('../../i18n/namespaces/account', () => ({
  useAccountI18n: () => accountZhCN,
}));

vi.mock('../../queries/account.queries', () => ({
  useAccountTicketsQuery: () => ({ data: { tickets: [] }, isLoading: false }),
  useAccountOrdersQuery: () => ({ data: { pages: [] }, isLoading: false }),
  useAccountTicketDetailQuery: () => ({ data: null }),
  useCreateTicketMutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useReplyTicketMutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useCloseTicketMutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
}));

describe('AccountTicketsTab 工单分类与 5 语种标签对齐', () => {
  it('工单分类下拉框选项严格等于 TICKET_CATEGORIES（不包含已废弃的 login_help/billing）', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <AccountTicketsTab onClearPreset={vi.fn()} onToast={vi.fn()} onError={vi.fn()} />
      </QueryClientProvider>
    );
    const selectMatch = html.match(/<select[^>]*id="tk-category"[^>]*>([\s\S]*?)<\/select>/);
    expect(selectMatch).not.toBeNull();
    const values = Array.from(selectMatch?.[1].matchAll(/<option[^>]*value="([^"]+)"/g) ?? []).map(
      (m) => m[1]
    );
    expect(values).toEqual([...TICKET_CATEGORIES]);
    expect(values).not.toContain('login_help');
    expect(values).not.toContain('billing');
  });

  it('5 语种 account 字典均包含全部工单分类与流水标签', () => {
    const requiredKeys = [
      'tkCatAfterSale',
      'tkCatOrderIssue',
      'tkCatAccountIssue',
      'tkCatRecharge',
      'tkCatOther',
      'txCdkRedeem',
      'txOrderRefund',
      'txRefundCompensation',
      'txCommissionClawback',
      'txWithdrawal',
      'txWithdrawalRefund',
      'txAgentUpgrade',
      'txAdminAdjust',
      'statusRiskReview',
      'statusGrouping',
      'tocStatusRiskReview',
      'tocStatusGrouping',
    ] as const;

    for (const dict of [accountZhCN, accountZhTW, accountEn, accountJa, accountKo]) {
      for (const key of requiredKeys) {
        expect(dict[key].trim().length, `缺少或为空: ${key}`).toBeGreaterThan(0);
      }
    }
  });
});
