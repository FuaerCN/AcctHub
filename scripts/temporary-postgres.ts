import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { freemem, tmpdir, totalmem } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { setTimeout as wait } from 'node:timers/promises';

import postgres from 'postgres';
// Windows 上本地构建、数据库和浏览器共用宿主内存。只在扩容前等待，清理路径不等待。
export async function waitForMemory(stage: string) {
  if (process.platform !== 'win32') return;
  const minimum = Math.min(3 * 1024 ** 3, totalmem() / 5);
  if (freemem() >= minimum) return;
  console.info(`等待宿主机释放内存，再启动${stage}`);
  for (let i = 0; i < 60; i++) {
    await wait(3000);
    if (freemem() >= minimum) return;
  }
  throw new Error(`宿主机可用内存不足，未启动${stage}`);
}
export async function temporaryDatabase(demo = false) {
  await waitForMemory('临时数据库');
  const password = randomBytes(24).toString('hex');
  const run = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  // 仅允许创建独立临时库，不向开发机已有数据库执行迁移。
  const bin = process.env.ACCT_TEST_PG_BIN ?? '';
  let id: string | undefined, dir: string | undefined;
  function native(command: string, ...args: string[]) {
    // Windows 子进程会继承控制进程的管道，常驻数据库不能占用调用方的输出句柄。
    return execFileSync(join(bin, command), args, {
      encoding: 'utf8',
      windowsHide: true,
      stdio: command === 'pg_ctl' ? 'ignore' : 'pipe',
    });
  }
  let folder = 'data';
  async function localPort() {
    if (!isAbsolute(bin) || !/PostgreSQL\) 16\./.test(native('postgres', '--version')))
      throw new Error('需要 PostgreSQL 16 的 bin 绝对路径');
    dir = mkdtempSync(join(tmpdir(), 'acct-test-pg-'));
    const pass = join(dir, 'password');
    writeFileSync(pass, password, { mode: 0o600 });
    native(
      'initdb',
      '-D',
      join(dir, 'data'),
      '-U',
      'postgres',
      '-A',
      'scram-sha-256',
      `--pwfile=${pass}`,
      '--locale=C',
      '-E',
      'UTF8'
    );
    rmSync(pass);
    return localStart();
  }
  async function localStart(fixed?: number) {
    if (!dir) throw new Error('未初始化临时集群');
    const listener = createServer().listen(fixed ?? 0, '127.0.0.1');
    await once(listener, 'listening');
    const addr = listener.address();
    listener.close();
    await once(listener, 'close');
    if (!addr || typeof addr === 'string') throw new Error('测试端口不可用');
    const { port } = addr;
    native(
      'pg_ctl',
      '-D',
      join(dir, folder),
      '-l',
      join(dir, 'server.log'),
      '-o',
      `-p ${port} -h 127.0.0.1`,
      '-w',
      'start'
    );
    return port;
  }
  async function dockerPort() {
    id = run(
      'run',
      '--rm',
      '--memory=512m',
      '--cpus=2',
      ...(demo ? ['--pull=never'] : []),
      '-d',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-p',
      '127.0.0.1::5432',
      '-e',
      `POSTGRES_PASSWORD=${password}`,

      ...(demo ? ['-e', 'POSTGRES_DB=accthub_demo'] : []),
      'postgres:16-alpine'
    );
    const port = run('port', id, '5432/tcp').split(':').at(-1);
    let ready = false;
    for (let i = 0; i < 60; i++) {
      await wait(500);
      try {
        run('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres');
        ready = true;
        break;
      } catch {
        /* 等待初始化 */
      }
    }
    if (!ready) throw new Error('临时数据库启动失败');
    return port;
  }
  function close() {
    if (id) run('rm', '-f', id);
    if (dir) {
      const data = join(dir, folder);
      if (existsSync(join(data, 'postmaster.pid'))) native('pg_ctl', '-D', data, '-m', 'fast', '-w', 'stop');
      rmSync(dir, { recursive: true, force: true });
    }
  }

  try {
    const port = bin ? await localPort() : await dockerPort();
    if (!port) throw new Error('未分配测试端口');
    if (bin && demo) {
      const client = postgres(`postgres://postgres:${password}@127.0.0.1:${port}/postgres`, { max: 1 });
      try {
        await client`create database accthub_demo`;
      } finally {
        await client.end();
      }
    }
    async function restart() {
      if (!dir) throw new Error('需要本机临时集群');
      native('pg_ctl', '-D', join(dir, folder), '-m', 'immediate', '-w', 'stop');
      return localStart(Number(port));
    }
    async function restore() {
      if (!dir || folder !== 'data') throw new Error('需要原始临时集群');
      const source = join(dir, folder);
      native('pg_ctl', '-D', source, '-m', 'fast', '-w', 'stop');
      if (existsSync(join(source, 'postmaster.pid'))) throw new Error('原库未完全停止');
      // 仅复制本次 initdb 创建、无外部表空间的已停机集群。
      cpSync(source, join(dir, 'restored'), { recursive: true, force: false, errorOnExist: true });
      folder = 'restored';
      return { port: await localStart() };
    }
    return { password, port, close, restart, restore };
  } catch (error) {
    close();
    throw error;
  }
}
