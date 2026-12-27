import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { freemem } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';

export const secret = () => randomBytes(32).toString('hex');
export const label = `acct${secret().slice(0, 12)}`;
export const image = `${label}:test`;
export const keys = Object.fromEntries(
  ['CARD', 'MFA', 'MAIL'].map((k) => [`STORE_${k}_KEYS`, JSON.stringify({ 1: secret() })])
);
const containers = new Set();
const networks = new Set();
let built = false;
let launched = false;
export function docker(args, env = {}, input) {
  // 内存紧张时停止扩容，清理、查询及已运行服务的停机命令不受限制。
  if (process.env.ACCT_LAB_SERIAL === '1' && ['build', 'create', 'run', 'start'].includes(args[0])) {
    const deadline = performance.now() + (launched ? 15000 : 90000);
    while (freemem() < 3 * 1024 ** 3) {
      if (performance.now() >= deadline) throw new Error('可用物理内存不足 3 GiB，停止新增实验负载');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
  return execFileSync('docker', args, {
    env: { ...process.env, ...env },
    input,
    stdio: ['pipe', 'pipe', 'inherit'],
    encoding: 'utf8',
    timeout: args[0] === 'build' ? 600000 : 300000,
    maxBuffer: 8000000,
  }).trim();
}
export function build() {
  docker(['build', '-q', '-t', image, '-f', 'Store.Dockerfile', '.']);
  built = true;
}
export function network(name, loopback = false) {
  const id = `${label}-${name}`;
  docker(['network', 'create', ...(loopback ? [] : ['--internal']), id]);
  networks.add(id);
  return id;
}
export function start(name, net, containerImage, args = [], env = {}, flags = [], detached = true) {
  const id = `${label}-${name}`;
  const [primary, extra] = Array.isArray(net) ? net : [net];
  if (extra && !detached) throw new Error('双网络仅支持常驻服务');
  const command = [
    extra ? 'create' : 'run',
    // 仅约束隔离实验容器，不改变生产部署参数。
    '--memory=512m',
    '--cpus=2',
    '--name',
    id,
    '--network',
    primary,
    '--network-alias',
    name,
    ...(extra ? [] : detached ? ['-d'] : ['--rm']),
    ...flags,
    ...Object.keys(env).flatMap((k) => ['-e', k]),
    containerImage,
    ...args,
  ];
  containers.add(id);
  const result = docker(command, env);
  launched = true;
  if (extra) {
    docker(['network', 'connect', '--alias', name, extra, id]);
    docker(['start', id]);
  }
  if (detached) return id;
  containers.delete(id);
  return result;
}
export async function ready(id) {
  for (let i = 0; i < 60; i++) {
    try {
      docker(['exec', id, 'pg_isready', '-q', '-h', '127.0.0.1', '-U', 'postgres']);
      return;
    } catch {
      await wait(500);
    }
  }
  throw new Error('数据库启动超时');
}
export function cleanup() {
  for (const id of [...containers].reverse()) {
    try {
      docker(['rm', '-f', '-v', id]);
    } catch {
      console.error('请核对测试实例', id);
    }
  }
  for (const net of networks) docker(['network', 'rm', net]);
  if (built) docker(['image', 'rm', image]);
}
