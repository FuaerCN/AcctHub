import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { z } from 'zod';
import type { FormAnswers } from '../../packages/contracts/forms';
import { catalog, order } from '../../packages/contracts/store.ts';
import { type Action, snapshot } from './order-intent';

const errors = [
  'STORAGE',
  'BELOW_COST',
  'SOLD_OUT',
  'REQUEST_CHANGED',
  'PRICE_CHANGED',
  'ORDER_FINAL',
  'INSUFFICIENT',
  'UNAUTHORIZED',
  'INVALID',
  'CONFLICT',
  'UNAVAILABLE',
  'STALE',
  'PAUSED',
  'DUPLICATE',
  'NOT_FOUND',
  'FULFILLMENT_LIMIT',
  'REVIEW_REQUIRED',
  'RATE_LIMITED',
  'FORBIDDEN',
] as const;
type Issue = (typeof errors)[number] | 'INTERNAL';

let requestHeaders: ((path: string) => Record<string, string>) | undefined;
export function installRequestHeaders(provider: (path: string) => Record<string, string>) {
  requestHeaders = provider;
}

// 半小时内同一标签页只传随机访问编号和来源分类，不传入站网址。
function visitHeaders(): Record<string, string> {
  try {
    if (navigator.doNotTrack === '1') return {};
    const key = 'accthub.visit';
    const [id, expiry, source] = (sessionStorage.getItem(key) ?? '').split('|');
    if (id && Number(expiry) > Date.now()) return { 'X-Visit': id, 'X-Visit-Source': source };
    const params = new URLSearchParams(location.search);
    const host = document.referrer ? new URL(document.referrer).hostname : '';
    const channel =
      params.has('utm_campaign') || params.has('utm_source')
        ? 'campaign'
        : !host || host === location.hostname
          ? 'direct'
          : /(^|\.)(google|bing|baidu|duckduckgo)\./.test(host)
            ? 'search'
            : /(^|\.)(x|facebook|instagram|reddit|t)\.(com|me)$/.test(host)
              ? 'social'
              : 'referral';
    const next = crypto.randomUUID();
    sessionStorage.setItem(key, [next, Date.now() + 1800000, channel].join('|'));
    return { 'X-Visit': next, 'X-Visit-Source': channel };
  } catch {
    return {};
  }
}
export async function api<T>(
  schema: z.ZodType<T>,
  session: string,
  path: string,
  init?: RequestInit
): Promise<T> {
  try {
    const attribution = visitHeaders();
    const context = requestHeaders?.(path)['X-Store-Context'];
    const response = await fetch(`/api${path}`, {
      cache: 'no-store',
      headers: {
        ...(init?.method === 'POST' ? attribution : {}),
        ...(context ? { 'X-Store-Context': context } : {}),
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(15000), ...(init?.signal ? [init.signal] : [])]),
    });
    const result = await response.json();
    if (!response.ok) {
      const { code } = z.object({ code: z.string() }).parse(result);
      if (response.status >= 500) throw new Error('INTERNAL');
      throw new Error(code);
    }
    return schema.parse(result);
  } catch (error) {
    if (error instanceof RangeError) throw new Error('INVALID');
    if (error instanceof Error && errors.some((code) => code === error.message)) throw error;
    throw new Error('INTERNAL');
  }
}

export const issue = (error: Error): Issue => errors.find((code) => code === error.message) ?? 'INTERNAL';

export function useShop(session: string, key: string) {
  // 答案只随当前请求发送，不进入 React Query 的操作记录。
  const answers = useRef<FormAnswers | undefined>(undefined);
  const client = useQueryClient();
  const store = useQuery<z.infer<typeof catalog>>({
    queryKey: ['store'],
    queryFn: ({ signal }) => api(catalog, session, '/store', { signal }),
    networkMode: 'always',
    retry: false,
  });
  const action = useMutation({
    networkMode: 'always',
    retry: false,
    mutationFn: async (cmd: Action) => {
      const buy = cmd.kind === 'buy';
      let intent: ReturnType<typeof snapshot>;
      try {
        intent = snapshot(cmd.kind === 'buy' ? { ...cmd, form: answers.current } : cmd);
      } catch {
        throw new Error('INVALID');
      }
      const { body, saved } = intent;
      try {
        sessionStorage.setItem(key, saved);
      } catch {
        throw new Error('STORAGE');
      }
      try {
        const path = buy ? '/orders' : `/orders/${encodeURIComponent(cmd.item.id)}/${cmd.kind}`;
        const result = await api(order, session, path, { method: 'POST', body: JSON.stringify(body) });
        if (sessionStorage.getItem(key) === saved) sessionStorage.removeItem(key);
        return result;
      } catch (error) {
        if (
          error instanceof Error &&
          !['INTERNAL', 'UNAUTHORIZED', 'RATE_LIMITED'].includes(issue(error)) &&
          sessionStorage.getItem(key) === saved
        )
          sessionStorage.removeItem(key);
        throw error;
      }
    },
    onSettled: () => {
      answers.current = undefined;
      return Promise.all([
        client.invalidateQueries({ queryKey: ['store'] }),
        client.invalidateQueries({ queryKey: ['orders'] }),
        client.invalidateQueries({ queryKey: ['results'] }),
        client.invalidateQueries({ queryKey: ['assets'] }),
        client.invalidateQueries({ queryKey: ['seats'] }),
      ]);
    },
  });
  return {
    store,
    answers,
    action,
    refresh: () =>
      Promise.all([
        store.refetch(),
        client.invalidateQueries({ queryKey: ['results'] }),
        client.invalidateQueries({ queryKey: ['orders'] }),
        client.invalidateQueries({ queryKey: ['groups'] }),
      ]),
  };
}

// 文件与 JSON 请求使用相同会话和错误码，失败后由调用方沿用原下载号。
export async function download(session: string, id: string, requestId: string, digest: string) {
  const response = await fetch(`/api/assets/${encodeURIComponent(id)}/download`, {
    method: 'POST',
    cache: 'no-store',
    headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ requestId, digest }),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    const problem = z.object({ code: z.string() }).safeParse(await response.json().catch(() => null));
    throw new Error(problem.success ? problem.data.code : 'INTERNAL');
  }
  if (response.headers.get('Content-Type') !== 'application/octet-stream') throw new Error('INTERNAL');
  return response.blob();
}
