import {
  adminMembersQuerySchema,
  adminUpdateMemberStatusSchema,
  USER_ACCOUNT_STATUSES,
  type UserAccountStatus,
} from '@shared/contracts/admin-members.contract';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { useAdminMembersQuery } from '../queries/admin.queries';
import { adminMembersApi } from './admin-members.api';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('adminMembersApi 与共享契约单源对齐（无 frozen 残留）', () => {
  it('类型级别严格对齐 UserAccountStatus 且不含 frozen', () => {
    type ListStatus = NonNullable<Parameters<typeof adminMembersApi.listMembers>[0]>['status'];
    type UpdateStatus = Parameters<typeof adminMembersApi.updateMemberStatus>[1]['status'];
    type QueryHookStatus = Parameters<typeof useAdminMembersQuery>[0]['status'];

    expectTypeOf<ListStatus>().toEqualTypeOf<'all' | UserAccountStatus | undefined>();
    expectTypeOf<UpdateStatus>().toEqualTypeOf<UserAccountStatus>();
    expectTypeOf<QueryHookStatus>().toEqualTypeOf<'all' | UserAccountStatus | undefined>();
  });

  it('运行时契约枚举与 Zod 校验严格拒绝 frozen', () => {
    expect(USER_ACCOUNT_STATUSES).toEqual(['active', 'blacklisted']);
    expect(adminMembersQuerySchema.safeParse({ status: 'frozen' }).success).toBe(false);
    expect(adminMembersQuerySchema.safeParse({ status: 'blacklisted' }).success).toBe(true);
    expect(adminUpdateMemberStatusSchema.safeParse({ status: 'frozen' }).success).toBe(false);
    expect(adminUpdateMemberStatusSchema.safeParse({ status: 'active' }).success).toBe(true);
  });

  it('listMembers 与 updateMemberStatus 发送标准查询参数与请求体', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method || 'GET',
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return Response.json({ ok: true, items: [], total: 0, page: 1, page_size: 20, summary: {} });
    });

    await adminMembersApi.listMembers({ q: 'alice', role: 'user', status: 'blacklisted', page: 2 });
    await adminMembersApi.updateMemberStatus(99, { status: 'blacklisted', reason: 'abuse' });

    expect(calls[0]).toEqual({
      url: '/api/admin/members?q=alice&role=user&status=blacklisted&page=2',
      method: 'GET',
      body: undefined,
    });
    expect(calls[1]).toEqual({
      url: '/api/admin/members/99/status',
      method: 'PUT',
      body: JSON.stringify({ status: 'blacklisted', reason: 'abuse' }),
    });
  });
});
