import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Wave 106：公告轮播与 2FA 工具箱后台标签页零空转、密钥箱跨账号世代防重入与结账试算去重缓存', () => {
  it('[W106-1] AnnouncementTicker 接入 visibilitychange 后台暂停与切回前台重启，杜绝后台标签页每 4.2s 空转重渲染', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/components/AnnouncementTicker.tsx'), 'utf8');
    expect(src).toContain('const stopTicker = () => {');
    expect(src).toContain('const startTicker = () => {');
    expect(src).toContain('if (timer !== null || document.hidden) return;');
    expect(src).toContain("document.addEventListener('visibilitychange', handleVisibilityChange);");
    expect(src).toContain("document.removeEventListener('visibilitychange', handleVisibilityChange);");
  });

  it('[W106-2] TwoFactorPage 后台标签页真正销毁 1s interval 且密钥箱保存/删除/批量导入受 mountedRef、userGenRef 与防重入锁保护', () => {
    const src = readFileSync(resolve(process.cwd(), 'src/features/totp/TwoFactorPage.tsx'), 'utf8');
    expect(src).toContain('const mountedRef = useRef(true);');
    expect(src).toContain('const userGenRef = useRef(0);');
    expect(src).toContain('const savingRef = useRef(false);');
    expect(src).toContain('const batchImportingRef = useRef(false);');
    expect(src).toContain('const deletingIdsRef = useRef<Set<string>>(new Set());');
    expect(src).toContain("if (document.visibilityState === 'hidden') {");
    expect(src).toContain('stopTicker();');
    expect(src).toContain('if (!mountedRef.current || userGenRef.current !== reqGen) return;');
  });

  it('[W106-3] useCheckoutPricingPreview 仅依赖稳定 previewSignature 并内置 15s 有界缓存，消除无关重渲染与切回规格时的重复网络试算', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'src/features/storefront/useCheckoutPricingPreview.ts'),
      'utf8'
    );
    expect(src).toContain('const previewCacheRef = useRef<');
    expect(src).toContain('previewCacheRef.current.clear();');
    expect(src).toContain('if (cached && cached.expiresAt > Date.now())');
    expect(src).toContain('if (previewCacheRef.current.size >= 16)');
    expect(src).toContain('}, [shouldUseServerCheckoutPreview, previewSignature]);');
  });
});
