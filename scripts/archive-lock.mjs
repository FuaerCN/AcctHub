import { unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 同一调度账号和临时目录内排他。异常中断后由运维核对进程与容器，再手工移除遗留锁。
export function acquire(task, label) {
  const path = join(tmpdir(), `accthub-${task}.lock`);
  try {
    writeFileSync(path, JSON.stringify({ pid: process.pid, started: new Date().toISOString(), label }), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`已有任务或遗留锁，请检查 ${path}`);
    throw new Error('无法创建归档任务锁');
  }
  process.once('exit', () => unlinkSync(path));
}
