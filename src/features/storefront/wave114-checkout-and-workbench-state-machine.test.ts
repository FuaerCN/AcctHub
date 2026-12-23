import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Wave 114：智能检索与运营弹窗异步世代隔离、跨商品/跨订单写锁防串台与错误态清理', () => {
  it('[W114-1] SmartSearchModal 接入 reqSeqRef、mountedRef 与 closingRef，防止快切预设乱序覆写且失败时清空旧商品列表', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/SmartSearchModal.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const reqSeqRef = useRef(0);');
    expect(src).toContain('const closingRef = useRef(false);');
    expect(src).toContain('const reqSeq = ++reqSeqRef.current;');
    expect(src).toContain('if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;');
    expect(src).toContain('setItems([]);');
    expect(src).toContain('const closeSeq = ++reqSeqRef.current;');
  });

  it('[W114-2] AdminCardLookupModal 接入同步防重入锁 busyRef、请求世代 reqSeqRef 与卸载/关闭守卫，杜绝关闭重开后陈旧结果回写', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/admin/AdminCardLookupModal.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const reqSeqRef = useRef(0);');
    expect(src).toContain('const busyRef = useRef(false);');
    expect(src).toContain('const closingRef = useRef(false);');
    expect(src).toContain('if (query.trim().length < 3 || loading || busyRef.current) return;');
    expect(src).toContain('if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;');
    expect(src).toContain('if (reqSeqRef.current === reqSeq) {\n        busyRef.current = false;\n      }');
  });

  it('[W114-3] CardVaultModal 按商品世代 scopeSeqRef 隔离导入/导出/删卡/复制回调，并在写入中锁定轻点关闭与全行删除按钮', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/CardVaultModal.tsx'), 'utf8');
    expect(src).toContain('const scopeSeqRef = useRef(0);');
    expect(src).toContain('const importBusyRef = useRef(false);');
    expect(src).toContain('const exportBusyRef = useRef(false);');
    expect(src).toContain('const deleteBusyRef = useRef(false);');
    expect(src).toContain('() => !importBusyRef.current && !deleteBusyRef.current');
    expect(src).toContain('if (!mountedRef.current || scopeSeqRef.current !== reqSeq) return;');
    expect(src).toContain("closedby: vaultBusy ? 'none' : 'any'");
    expect(src).toContain('disabled={deletingId !== null}');
  });

  it('[W114-4] AdminOrderDetailDrawer 按订单世代 orderScopeSeqRef 与同步 busyRef 保护拉黑/放行/补单，防止切单误清草稿与在途误关抽屉', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/admin/AdminOrderDetailDrawer.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const orderScopeSeqRef = useRef(0);');
    expect(src).toContain('const busyRef = useRef(false);');
    expect(src).toContain('const closingRef = useRef(false);');
    expect(src).toContain('attachDialogLightDismissFallback(dlg, onClose, () => !busyRef.current)');
    expect(src).toContain('if (busy || busyRef.current) return;');
    expect(src).toContain('if (!mountedRef.current || orderScopeSeqRef.current !== reqSeq) return;');
    expect(src).toContain("closedby: busy ? 'none' : 'any'");
  });
});
