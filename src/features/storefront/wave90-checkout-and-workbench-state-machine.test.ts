import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Wave 90：认证弹窗世代撤票、会员中心 SSO 防重入、代理支付生命周期守卫与后台订单卸载保护', () => {
  it('[W90-1] AuthModal 绑定单调世代序号与卸载/切模式守卫，失效认证自动撤票并阻断在途关闭与凭据残留', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/AuthModal.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const authSeqRef = useRef(0);');
    expect(src).toContain('const sendCodeSeqRef = useRef(0);');
    expect(src).toContain('const closingRef = useRef(false);');
    expect(src).toContain('if (submitBusyRef.current || loading) return;');
    expect(src).toContain('attachDialogLightDismissFallback(dialog, onClose, () => !submitBusyRef.current)');
    expect(src).toContain("closedby: loading ? 'none' : 'any'");
    expect(src).toContain(
      'if (!mountedRef.current || authSeqRef.current !== reqSeq || getAuthScope() !== priorScope)'
    );
    expect(src).toContain('if (!mountedRef.current || sendCodeSeqRef.current !== reqSeq) return;');
    expect(src).toContain('if (mountedRef.current && authSeqRef.current === closeSeq)');
  });

  it('[W90-2] AccountCenterPage 分站 SSO 跳转绑定忙锁与账号世代守卫，切号时清空预填工单状态', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/account/AccountCenterPage.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const ssoBusyRef = useRef(false);');
    expect(src).toContain('const sessionSeqRef = useRef(0);');
    expect(src).toContain('const prevUserIdRef = useRef<number | undefined>(user?.id);');
    expect(src).toContain('setPresetTicket(null);');
    expect(src).toContain('if (ssoBusyRef.current || issueSsoMutation.isPending) return;');
    expect(src).toContain('const reqSeq = ++sessionSeqRef.current;');
    expect(src).toContain('if (sessionSeqRef.current === reqSeq)');
  });

  it('[W90-3] AgentTierPayModal 关闭动画与 useAgentTierPay 支付确认/回调均受世代与卸载守卫保护', () => {
    const modalSrc = readFileSync(resolve(process.cwd(), 'src/features/agent/AgentTierPayModal.tsx'), 'utf8');
    expect(modalSrc).toContain('const mountedRef = useRef(true);');
    expect(modalSrc).toContain('const closeSeqRef = useRef(0);');
    expect(modalSrc).toContain('const closeSeq = ++closeSeqRef.current;');
    expect(modalSrc).toContain('if (mountedRef.current && closeSeqRef.current === closeSeq)');

    const hookSrc = readFileSync(resolve(process.cwd(), 'src/features/agent/useAgentTierPay.tsx'), 'utf8');
    expect(hookSrc).toContain('const mountedRef = useRef(true);');
    expect(hookSrc).toContain('confirmBusyRef.current = false;');
    expect(hookSrc).toContain('if (!mountedRef.current) return;');
    expect(hookSrc).toContain(
      'if (paySessionSeqRef.current !== reqSeq || latestUserIdRef.current !== reqUserId) return;'
    );
    expect(hookSrc).toContain(
      'if (paySessionSeqRef.current !== paidSeq || latestUserIdRef.current !== paidUserId) return;'
    );
    expect(hookSrc).toContain('if (paySessionSeqRef.current === reqSeq)');
  });

  it('[W90-4] AdminOrdersTab 人工发货与补发邮件异步回调受 mountedRef 卸载守卫约束', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/admin/AdminOrdersTab.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('mountedRef.current = false;');
    expect(src).toContain('if (!mountedRef.current) return;');
    expect(src).toContain('if (mountedRef.current) setResendingOrderNo(null);');
  });
});
