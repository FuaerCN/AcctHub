import { setTimeout as wait } from 'node:timers/promises';

export function unavailable(error: unknown) {
  for (const failure of [error, error instanceof Error ? error.cause : undefined]) {
    if (
      failure instanceof Error &&
      'code' in failure &&
      typeof failure.code === 'string' &&
      /^(?:08[A-Z0-9]{3}|25006|57P0[123]|ECONNRESET|EPIPE|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|CONNECT_TIMEOUT|CONNECTION_CLOSED|CONNECTION_ENDED|CONNECTION_DESTROYED)$/.test(
        failure.code
      )
    )
      return true;
  }
  return false;
}

// 仅在启动阶段重做幂等的配置校验，不替业务事务重试。配置不合格时立即退出。
export async function verifyAtStartup(verify: () => Promise<void>) {
  const deadline = performance.now() + 60000;
  let reported = false;
  for (;;) {
    try {
      await verify();
      return;
    } catch (error) {
      if (!unavailable(error) || performance.now() >= deadline) throw error;
      if (!reported) console.warn('启动时数据库不可用，等待写入口恢复');
      reported = true;
      await wait(1000);
    }
  }
}
