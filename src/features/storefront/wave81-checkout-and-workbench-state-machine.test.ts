import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Wave 81：前端查单世代隔离、沙盒收银台二维码取消、分站订单全局锁与会员展开态账号隔离', () => {
  it('[W81-1] OrdersPage 查单绑定单调序号与同步忙锁，清空输入、切号及卸载时原子吊销在途回写', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/pages/OrdersPage.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const lookupSeqRef = useRef(0);');
    expect(src).toContain('const lookupBusyRef = useRef(false);');
    expect(src).toContain('const prevUserIdRef = useRef<number | undefined>(user?.id);');
    expect(src).toContain(
      'if (lookupBusyRef.current || searching || (challengeEnabled && !challengeToken)) return;'
    );
    expect(src).toContain('const reqSeq = ++lookupSeqRef.current;');
    expect(src).toContain('if (!mountedRef.current || lookupSeqRef.current !== reqSeq) return;');
    expect(src).toContain('if (!mountedRef.current || lookupSeqRef.current !== copySeq) return;');
  });

  it('[W81-2] DemoCashierModal 二维码生成附带 cancelled 清理守卫，提交期间禁用支付渠道切换按钮', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/DemoCashierModal.tsx'), 'utf8');
    expect(src).toContain('let cancelled = false;');
    expect(src).toContain('if (!cancelled) setQrDataUrl(url);');
    expect(src).toContain("if (!cancelled) setQrDataUrl('');");
    expect(src).toContain('cancelled = true;');
    const alipayIdx = src.indexOf("aria-pressed={channel === 'alipay'}");
    const wechatIdx = src.indexOf("aria-pressed={channel === 'wechat'}");
    expect(alipayIdx).toBeGreaterThan(-1);
    expect(wechatIdx).toBeGreaterThan(-1);
    expect(src.slice(alipayIdx - 80, alipayIdx)).toContain('disabled={submitting}');
    expect(src.slice(wechatIdx - 80, wechatIdx)).toContain('disabled={submitting}');
  });

  it('[W81-3] AgentStoreOrdersTab 统一全局忙锁并禁用所有行操作按钮，异步回调受 mountedRef 守卫', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/agent/AgentStoreOrdersMembersTabs.tsx'),
      'utf8'
    );
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const runOrderAction = async (orderNo: string, task: () => Promise<void>) => {');
    expect(src).toContain('if (mountedRef.current) setBusyOrderNo(null);');
    expect(src).not.toContain('disabled={busyOrderNo === o.order_no}');
    expect(src).toContain('disabled={busyOrderNo !== null}');
  });

  it('[W81-4] AccountOrdersTab 在切换会员账号时自动清空卡密展开映射，阻断跨账号视图残留', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/account/AccountOrdersTab.tsx'), 'utf8');
    expect(src).toContain('const prevUserIdRef = useRef(user.id);');
    expect(src).toContain('if (prevUserIdRef.current === user.id) return;');
    expect(src).toContain('setExpandedMap({});');
  });
});
