/**
 * Query Hooks 底座行为与 i18n 增删回归测试
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminApi } from '../api/admin.api';
import { agentApi } from '../api/agent.api';
import { upstreamApi } from '../api/upstream.api';
import { queryClient as sessionClient } from '../app/query-client';
import { commonModalsEn } from '../i18n/namespaces/common-modals/en';
import { commonModalsJa } from '../i18n/namespaces/common-modals/ja';
import { commonModalsKo } from '../i18n/namespaces/common-modals/ko';
import { commonModalsZhCN } from '../i18n/namespaces/common-modals/zh-CN';
import { commonModalsZhTW } from '../i18n/namespaces/common-modals/zh-TW';
import { docsEn } from '../i18n/namespaces/docs/en';
import { docsJa } from '../i18n/namespaces/docs/ja';
import { docsKo } from '../i18n/namespaces/docs/ko';
import { docsZhCN } from '../i18n/namespaces/docs/zh-CN';
import { docsZhTW } from '../i18n/namespaces/docs/zh-TW';
import { useInvalidateAccountQueries } from './account.queries';
import {
  useCreateAdminProductMutation,
  useDeleteAdminProductMutation,
  useUpdateAdminProductMutation,
} from './admin.queries';
import {
  useCreateAdminAnnouncementMutation,
  useCreateAdminHelpMutation,
  useDeleteAdminAnnouncementMutation,
  useDeleteAdminHelpMutation,
  useReplaceTicketViaUpstreamMutation,
  useRetryReplacementEmailMutation,
  useUpdateAdminAnnouncementMutation,
  useUpdateAdminHelpMutation,
} from './admin-ops.queries';
import {
  useCreateAgentAnnouncementMutation,
  useResendAgentOrderEmailMutation,
  useUpdateAgentNoticeSettingsMutation,
} from './agent-ops.queries';
import { queryKeys } from './query-keys';
import { useDeleteUpstreamBindingMutation, useSaveUpstreamBindingMutation } from './upstream.queries';

function mountHook<T>(hook: () => T, client = new QueryClient()): { result: T; client: QueryClient } {
  let captured!: T;
  function Probe() {
    captured = hook();
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>
  );
  return { result: captured, client };
}

describe('Query Hooks 底座与精准缓存失效', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('useInvalidateAccountQueries 同时失效内层 account 与外层 me/catalog，不误触发 bootstrap', async () => {
    const innerClient = new QueryClient();
    const innerSpy = vi.spyOn(innerClient, 'invalidateQueries').mockResolvedValue();
    const outerSpy = vi.spyOn(sessionClient, 'invalidateQueries').mockResolvedValue();

    const { result: invalidateAccountQueries } = mountHook(() => useInvalidateAccountQueries(), innerClient);
    await invalidateAccountQueries();

    expect(innerSpy).toHaveBeenCalledWith({ queryKey: ['account'] });
    expect(outerSpy).toHaveBeenCalledWith({ queryKey: ['auth', 'me'] });
    expect(outerSpy).toHaveBeenCalledWith({ queryKey: ['storefront', 'products'] });
    expect(outerSpy).toHaveBeenCalledWith({ queryKey: ['storefront', 'product'] });
    expect(outerSpy).not.toHaveBeenCalledWith({ queryKey: ['storefront', 'bootstrap'] });
  });

  it('主站公告与帮助文档 Mutations 精准失效子域与外层对应缓存', async () => {
    const innerClient = new QueryClient();
    const innerSpy = vi.spyOn(innerClient, 'invalidateQueries').mockResolvedValue();
    const outerSpy = vi.spyOn(sessionClient, 'invalidateQueries').mockResolvedValue();

    const createAnnSpy = vi.spyOn(adminApi, 'createAnnouncement').mockResolvedValue({ ok: true });
    const updateAnnSpy = vi.spyOn(adminApi, 'updateAnnouncement').mockResolvedValue({ ok: true });
    const deleteAnnSpy = vi.spyOn(adminApi, 'deleteAnnouncement').mockResolvedValue({ ok: true });

    await mountHook(() => useCreateAdminAnnouncementMutation(), innerClient).result.mutateAsync({
      title: 'T',
      content: 'C',
      level: 'info',
      audience: 'storefront',
      is_pinned: false,
    });
    await mountHook(() => useUpdateAdminAnnouncementMutation(), innerClient).result.mutateAsync({
      id: 12,
      payload: { title: 'T2' },
    });
    await mountHook(() => useDeleteAdminAnnouncementMutation(), innerClient).result.mutateAsync(12);

    expect(createAnnSpy).toHaveBeenCalledTimes(1);
    expect(updateAnnSpy).toHaveBeenCalledWith(12, { title: 'T2' });
    expect(deleteAnnSpy).toHaveBeenCalledWith(12);
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.adminAnnouncements() });
    expect(outerSpy).toHaveBeenCalledWith({ queryKey: ['storefront', 'bootstrap'] });

    innerSpy.mockClear();
    outerSpy.mockClear();

    const createHelpSpy = vi.spyOn(adminApi, 'createHelp').mockResolvedValue({ ok: true });
    const updateHelpSpy = vi.spyOn(adminApi, 'updateHelp').mockResolvedValue({ ok: true });
    const deleteHelpSpy = vi.spyOn(adminApi, 'deleteHelp').mockResolvedValue({ ok: true });

    await mountHook(() => useCreateAdminHelpMutation(), innerClient).result.mutateAsync({
      category: 'guide',
      title: 'FAQ',
      content: '<p>Body</p>',
    });
    await mountHook(() => useUpdateAdminHelpMutation(), innerClient).result.mutateAsync({
      id: 7,
      payload: { title: 'FAQ2' },
    });
    await mountHook(() => useDeleteAdminHelpMutation(), innerClient).result.mutateAsync(7);

    expect(createHelpSpy).toHaveBeenCalledTimes(1);
    expect(updateHelpSpy).toHaveBeenCalledWith(7, { title: 'FAQ2' });
    expect(deleteHelpSpy).toHaveBeenCalledWith(7);
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.adminHelp() });
    expect(outerSpy).toHaveBeenCalledWith({ queryKey: ['storefront', 'help'] });
  });

  it('工单上游换新、邮件重发、商品 CRUD、分站通知/重发邮件与 SKU 绑定 Mutations 正常触发并失效缓存', async () => {
    const innerClient = new QueryClient();
    const innerSpy = vi.spyOn(innerClient, 'invalidateQueries').mockResolvedValue();
    const outerSpy = vi.spyOn(sessionClient, 'invalidateQueries').mockResolvedValue();

    vi.spyOn(upstreamApi, 'replaceTicketViaUpstream').mockResolvedValue({
      ok: true,
      status: 'delivered',
      mailStatus: 'sent',
      errorMessage: '',
      cards: ['CARD-1'],
      upstreamOrderNo: 'UP-1',
      upstreamSourceName: 'Src',
      cost: 5,
    });
    vi.spyOn(upstreamApi, 'retryReplacementEmail').mockResolvedValue({ mailStatus: 'sent' });
    vi.spyOn(agentApi, 'resendOrderEmail').mockResolvedValue({
      ok: true,
      to: 'u@example.com',
      mail_status: 'sent',
    });
    vi.spyOn(agentApi, 'updateNoticeSettings').mockResolvedValue({ ok: true });
    vi.spyOn(agentApi, 'createAnnouncement').mockResolvedValue({ id: 9, ok: true });
    vi.spyOn(adminApi, 'createProduct').mockResolvedValue({ id: 101, ok: true });
    vi.spyOn(adminApi, 'updateProduct').mockResolvedValue({ ok: true });
    vi.spyOn(adminApi, 'deleteProduct').mockResolvedValue({ ok: true });
    vi.spyOn(upstreamApi, 'saveBinding').mockResolvedValue({ ok: true, id: 33 });
    vi.spyOn(upstreamApi, 'deleteBinding').mockResolvedValue({ ok: true });

    await mountHook(() => useReplaceTicketViaUpstreamMutation(), innerClient).result.mutateAsync({
      ticketId: 5,
      payload: { quantity: 1 },
    });
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.adminTicket(5) });
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.upstreamLedger() });

    await mountHook(() => useRetryReplacementEmailMutation(), innerClient).result.mutateAsync(5);
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.adminTicket(5) });

    await mountHook(() => useResendAgentOrderEmailMutation(), innerClient).result.mutateAsync('ORD-1');
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: ['agent', 'store-orders'] });
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.agentMe() });

    await mountHook(() => useUpdateAgentNoticeSettingsMutation(), innerClient).result.mutateAsync({
      ticker_enabled: 'true',
    });
    await mountHook(() => useCreateAgentAnnouncementMutation(), innerClient).result.mutateAsync({
      title: 'A',
      content: 'B',
      level: 'info',
      audience: 'storefront',
      is_pinned: false,
    });
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: ['agent', 'notices'] });

    await mountHook(() => useCreateAdminProductMutation(), innerClient).result.mutateAsync({ title: 'P1' });
    await mountHook(() => useUpdateAdminProductMutation(), innerClient).result.mutateAsync({
      id: 101,
      payload: { is_active: 0 },
    });
    await mountHook(() => useDeleteAdminProductMutation(), innerClient).result.mutateAsync(101);
    expect(outerSpy).toHaveBeenCalledWith({ queryKey: ['storefront', 'products'] });

    await mountHook(() => useSaveUpstreamBindingMutation(), innerClient).result.mutateAsync({
      product_id: 101,
      spec_id: 'default',
      source_id: 2,
      upstream_item_id: 'item-1',
    });
    await mountHook(() => useDeleteUpstreamBindingMutation(), innerClient).result.mutateAsync({
      bindingId: 33,
      productId: 101,
    });
    expect(innerSpy).toHaveBeenCalledWith({ queryKey: queryKeys.upstreamBindings(101) });
  });
});

describe('common-modals 与 docs 5 语种字典校验', () => {
  it('common-modals 5 语种均包含 hdrPrimaryNavAria 且无空值', () => {
    const dicts = [commonModalsZhCN, commonModalsZhTW, commonModalsEn, commonModalsJa, commonModalsKo];
    for (const d of dicts) {
      expect(typeof d.hdrPrimaryNavAria).toBe('string');
      expect(d.hdrPrimaryNavAria.trim().length).toBeGreaterThan(0);
    }
  });

  it('docs 5 语种已清理 tenantCardDescPart* 与 tenantSlug* 死键且键集合 100% 对称', () => {
    const removedKeys = [
      'tenantCardDescPart1',
      'tenantCardDescPart2',
      'tenantCardDescPart3',
      'tenantSlugLabel',
      'tenantSlugPlaceholder',
    ];
    const baseKeys = Object.keys(docsZhCN).sort();
    for (const key of removedKeys) {
      expect(baseKeys).not.toContain(key);
    }
    expect(baseKeys).toContain('tenantCardTitle');

    for (const dict of [docsZhTW, docsEn, docsJa, docsKo]) {
      expect(Object.keys(dict).sort()).toEqual(baseKeys);
    }
  });
});
