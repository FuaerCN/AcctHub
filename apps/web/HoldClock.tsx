import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import { checkout } from '../../packages/contracts/store';
import type { Text } from './fields';
import { api } from './shop';

// 以服务器返回的剩余时长校准倒计时。仅预留改变时刷新商品与订单。
export function HoldClock({
  held,
  lang,
  session,
  t,
}: {
  held: z.infer<typeof checkout>;
  lang: string;
  session: string;
  t: Text;
}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['checkout', held.requestId],
    queryFn: ({ signal }) => api(checkout.nullable(), session, '/checkout', { signal }),
    retry: false,
    refetchInterval: import.meta.env.MODE === 'demo' ? false : 10000,
    gcTime: 0,
  });
  const [left, setLeft] = useState(held.secondsLeft);
  const { data, dataUpdatedAt, refetch } = query;
  useEffect(() => {
    if (!dataUpdatedAt || data === undefined) return;
    if (data?.requestId !== held.requestId) {
      for (const key of ['store', 'orders', 'assets', 'refunds'])
        void client.invalidateQueries({ queryKey: [key] });
      return;
    }
    const end = performance.now() + 1000 * data.secondsLeft;
    setLeft(data.secondsLeft);
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((end - performance.now()) / 1000));
      setLeft(seconds);
      if (!seconds) {
        clearInterval(timer);
        void refetch();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [data, dataUpdatedAt, client, held.requestId, refetch]);
  return (
    <>
      <time dateTime={held.expiresAt.toISOString()}>{held.expiresAt.toLocaleString(lang)}</time> ·{' '}
      <span role="timer">
        {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
      </span>
      {query.isError && (
        <button type="button" onClick={() => refetch()}>
          {t.retry}
        </button>
      )}
    </>
  );
}
