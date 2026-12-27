// 仅在独立实验容器中作为 init 的直接子进程运行。退出时 init 随之结束并销毁共享命名空间。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { constants, existsSync, openSync, readSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

assert.equal(process.ppid, 1);
assert.equal(process.argv[1], '/device.mjs');
const pipe = '/watch/device';
if (!existsSync(pipe)) execFileSync('mkfifo', ['-m', '622', pipe]);
// 阻塞的管道读会令进程退出时等待工作线程，导致超时后没有断机。
const fd = openSync(pipe, constants.O_RDWR | constants.O_NONBLOCK);
const bytes = Buffer.alloc(256);
let timer;
let timeout;
let buffer = '';
while (true) {
  try {
    buffer += bytes.toString('ascii', 0, readSync(fd, bytes));
  } catch (e) {
    if (e.code !== 'EAGAIN') throw e;
    await wait(50);
    continue;
  }
  while (buffer) {
    if (buffer.startsWith('C') && !buffer.includes('\n')) break;
    clearTimeout(timer);
    if (buffer.startsWith('V')) {
      buffer = buffer.slice(1);
      timeout = undefined;
      continue;
    }
    if (buffer.startsWith('C')) {
      const command = /^Ctimeout=(\d+)\n/.exec(buffer);
      assert(command);
      timeout = Number(command[1]);
      assert.equal(timeout, 10);
      buffer = buffer.slice(command[0].length);
      console.log('已设定设备超时秒数', timeout);
    } else {
      assert(buffer.startsWith('1') && timeout);
      buffer = buffer.slice(1);
    }
    timer = setTimeout(() => process.exit(42), timeout * 1000);
  }
}
