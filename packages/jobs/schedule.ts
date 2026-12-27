import { setTimeout as delay } from 'node:timers/promises';

// 独立循环，慢查询或渠道超时不会拖延订单履约。一次执行完成后再开始计时。
export async function schedule(
  name: string,
  interval: number,
  signal: AbortSignal,
  run: () => Promise<unknown>
) {
  while (!signal.aborted) {
    try {
      await run();
    } catch (error) {
      console.error(
        JSON.stringify({
          task: name,
          result: 'failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
    }
    try {
      await delay(interval, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
}
