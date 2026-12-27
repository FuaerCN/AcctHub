import { isIP } from 'node:net';
import type { z } from 'zod';
import { type feed, quote } from './quote.ts';

async function read(url: string, request: typeof fetch) {
  const response = await request(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('汇率源不可用');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0,
    body = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 8192) throw new Error('汇率响应过大');
      body += decoder.decode(chunk.value, { stream: true });
    }
    return quote.parse(JSON.parse(body + decoder.decode()));
  } finally {
    await reader.cancel();
  }
}

type Feed = z.infer<typeof feed>;
export function createSource(
  url = process.env.FX_SOURCE_URL,
  age = process.env.FX_MAX_AGE_SECONDS,
  request: typeof fetch = fetch,
  now: () => number = Date.now
) {
  if (!url?.trim()) return async (): Promise<Feed> => ({ status: 'off' });
  const source = URL.canParse(url) ? new URL(url) : null;
  const seconds = age || '86400';
  if (
    source?.protocol !== 'https:' ||
    source.username ||
    source.password ||
    source.hash ||
    !source.hostname.includes('.') ||
    isIP(source.hostname) ||
    source.hostname.startsWith('[') ||
    source.hostname.endsWith('.') ||
    !/^\d{2,6}$/.test(seconds) ||
    Number(seconds) < 60 ||
    Number(seconds) > 604800
  )
    throw new Error('汇率源或有效期配置无效');
  const endpoint = source.href;
  const ttl = Number(seconds) * 1000;
  let cached: z.infer<typeof quote> | undefined;
  let due = 0;
  let loading: Promise<void> | undefined;
  // 同一进程共享在途请求。短暂故障可继续展示仍在有效期内的快照，绝不延长有效期。
  async function update() {
    try {
      const next = await read(endpoint, request);
      const time = Date.parse(next.asOf);
      const current = now();
      if (time > current || time + ttl <= current || (cached && time < Date.parse(cached.asOf)))
        throw new Error('汇率时点无效');
      cached = next;
      due = Math.min(current + Math.min(300000, ttl / 2), time + ttl);
    } catch {
      due = now() + 15000;
    }
  }
  return async (): Promise<Feed> => {
    if (now() >= due) {
      loading ??= update().finally(() => {
        loading = undefined;
      });
      await loading;
    }
    if (cached) {
      const elapsed = now() - Date.parse(cached.asOf);
      if (elapsed >= 0 && elapsed < ttl)
        return { status: 'ready', quote: cached, remainingMs: ttl - elapsed };
    }
    return { status: 'unavailable' };
  };
}
