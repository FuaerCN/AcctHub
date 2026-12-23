import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { AgentWithdrawalSection } from '../../../features/agent/AgentWithdrawalSection';
import { fmt } from '../../index';
import { agentEn } from './en';
import { agentJa } from './ja';
import { agentKo } from './ko';
import { agentZhCN } from './zh-CN';
import { agentZhTW } from './zh-TW';

vi.mock('./index', async () => {
  const { agentZhCN } = await import('./zh-CN');
  return { useAgentI18n: () => agentZhCN };
});

describe('[B53] 提现文案说明财务手工打款后才显示已打款', () => {
  it.each([
    ['zh-CN', agentZhCN, /待审核/, /手工打款/, /已打款/],
    ['zh-TW', agentZhTW, /待審核/, /手動匯款/, /已打款/],
    ['en', agentEn, /pending review/i, /manual transfer/i, /paid/i],
    ['ja', agentJa, /審査待ち/, /手動で送金/, /送金済み/],
    ['ko', agentKo, /심사 대기/, /수동 송금/, /송금 완료/],
  ])('%s', (_locale, dict, pending, manual, paid) => {
    expect(dict.ovWdSuccessToast).toMatch(pending);
    expect(dict.ovWdHistoryHint).toMatch(manual);
    expect(dict.ovWdHistoryHint).toMatch(paid);
    expect(dict.ovWdOffsetSuccessToast).toBeTruthy();
  });
});

describe('AgentWithdrawalSection 欠款核销上限与禁用态渲染', () => {
  function renderWithdrawal(balance: number, receivableAmount: number) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(AgentWithdrawalSection, {
          balance,
          receivableAmount,
          withdrawalFeePct: 0,
          withdrawals: [],
          onRefresh: async () => undefined,
          onRefreshUser: () => undefined,
          onToast: () => undefined,
          onError: () => undefined,
        })
      )
    );
  }

  it('存在待核销欠款时展示警告条并按净可提上限限制输入框与按钮文案', () => {
    const html = renderWithdrawal(100, 35);
    const expectedNotice = fmt(agentZhCN.ovWdReceivableNotice, {
      receivable: '35.00',
      max: '65.00',
    });
    expect(html).toContain('role="status"');
    expect(html).toContain(expectedNotice);
    expect(html).toContain('max="65"');
    expect(html).toContain(fmt(agentZhCN.ovWdSubmitBtn, { balance: '65.00' }));
    expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*\bdisabled=""/);
  });

  it('扣除待核销欠款后净可提不足 10 元时禁用提现提交按钮', () => {
    const html = renderWithdrawal(35, 30);
    expect(html).toContain('role="status"');
    expect(html).toContain('max="5"');
    expect(html).toContain(fmt(agentZhCN.ovWdSubmitBtn, { balance: '5.00' }));
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""/);
  });

  it('无欠款时不渲染欠款警告条并允许全额提现', () => {
    const html = renderWithdrawal(100, 0);
    expect(html).not.toContain('role="status"');
    expect(html).toContain('max="100"');
    expect(html).toContain(fmt(agentZhCN.ovWdSubmitBtn, { balance: '100.00' }));
  });
});
