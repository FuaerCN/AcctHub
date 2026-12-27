import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { docker, network, start } from './docker.mjs';
import { port, publish, until } from './ingress.mjs';

// 只模拟角色探针，在隔离网络中向写端口发送标识请求，不提升真实副本。
export async function checkWriter(dir) {
  const net = network('roles', true);
  const candidates = ['db1', 'db2', 'db3'].map((name, i) => {
    const file = join(dir, `${name}.caddy`);
    writeFileSync(
      file,
      `{
 admin off
}
:8008 {
 respond /primary ${i === 2 ? 503 : 200}
}
:5432 {
 respond "${name}"
}
`
    );
    return start(`role-${name}`, net, 'caddy:2-alpine', [], {}, [
      '--network-alias',
      name,
      '-v',
      `${file}:/etc/caddy/Caddyfile:ro`,
    ]);
  });
  const proxy = start('check-writer', net, 'haproxy:3.2-alpine', [], {}, [
    ...publish(5432),
    '-v',
    `${resolve('deploy/ha/haproxy.cfg')}:/usr/local/etc/haproxy/haproxy.cfg:ro`,
    '--health-cmd',
    'wget -q -O /dev/null http://127.0.0.1:8404/readyz',
    '--health-interval',
    '1s',
    '--health-retries',
    '2',
  ]);
  const url = `http://127.0.0.1:${port(proxy)}/`;
  const read = async () => {
    try {
      const result = await fetch(url, {
        headers: { Connection: 'close' },
        signal: AbortSignal.timeout(2000),
      });
      return await result.text();
    } catch {
      return null;
    }
  };
  const health = () => docker(['inspect', '--format', '{{.State.Health.Status}}', proxy]);
  await until(() => health() === 'unhealthy', '冲突探针未阻止引流', 15);
  // 两个独立探针必须同时可达，排除代理仍未启动就误判通过的情况。
  for (const name of ['db1', 'db2'])
    docker(['exec', proxy, 'wget', '-q', '-O', '/dev/null', `http://${name}:8008/primary`]);
  assert.equal(await read(), null);
  docker(['stop', '-t', '0', candidates[1]]);
  await until(() => health() === 'healthy', '唯一主节点未获准写入', 15);
  assert.equal(await read(), 'db1');
  const session = connect(port(proxy), '127.0.0.1');
  try {
    await once(session, 'connect');
    session.write('GET / HTTP/1.1\r\nHost: writer\r\n\r\n');
    let reply = '';
    session.on('data', (bytes) => {
      reply += bytes;
    });
    await until(() => reply.includes('db1'), '未建立旧主长连接', 5);
    assert(!session.destroyed);
    session.on('error', (e) => assert.equal(e.code, 'ECONNRESET'));
    docker(['start', candidates[1]]);
    await until(() => health() === 'unhealthy', '出现两个主节点时未阻止引流', 15);
    assert.equal(await read(), null);
    await until(() => session.destroyed, '角色冲突未关闭旧主长连接', 5);
  } finally {
    session.destroy();
  }
  docker(['stop', '-t', '0', candidates[0]]);
  await until(() => health() === 'healthy', '冲突消除后未恢复', 15);
  assert.equal(await read(), 'db2');
  docker(['stop', '-t', '0', proxy, ...candidates]);
  console.log('双主拒写、恢复单主、再次冲突断开旧会话、切至另一主节点通过');
}
