import { writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { caddyfile } from '../store-edge.mjs';
import { docker, start } from './docker.mjs';
export const publish = (n) => ['-p', `127.0.0.1::${n}`];
export const port = (node, n = 5432) =>
  Number(
    docker(['port', node, `${n}/tcp`])
      .split(':')
      .at(-1)
  );
export async function until(test, reason, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await test();
    if (value) return value;
    await wait(350);
  }
  throw new Error(reason);
}
export async function entrance(net, dir, targets, token) {
  const name = 'failover.test';
  const file = join(dir, 'Caddyfile');
  // 仅实验入口额外记录实际选中的节点。TLS 信任只在本次请求生效。
  const config = caddyfile({ STORE_ORIGIN: `https://${name}`, STORE_API_NODES: JSON.stringify(targets) })
    .replace('admin off', 'admin off\n  local_certs')
    .replace(
      'header_up Host',
      'header_down X-Lab-Node {http.reverse_proxy.upstream.hostport}\n    header_up Host'
    );
  writeFileSync(file, config);
  const edge = start('edge', net, 'caddy:2-alpine', [], {}, [
    ...publish(443),
    '-v',
    `${file}:/etc/caddy/Caddyfile:ro`,
  ]);
  let ca;
  await until(async () => {
    try {
      ca = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      return ca.includes('BEGIN CERTIFICATE');
    } catch {
      return false;
    }
  }, '未生成本地证书');
  const targetPort = port(edge, 443);
  function send(path = '/readyz', body) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: targetPort,
          servername: name,
          ca,
          method: body ? 'POST' : 'GET',
          path,
          headers: {
            Host: name,
            ...(body ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } : {}),
          },
          signal: AbortSignal.timeout(3500),
        },
        (r) => {
          let raw = '';
          r.setEncoding('utf8');
          r.on('data', (part) => {
            raw += part;
          });
          r.once('error', reject);
          r.once('end', () => {
            try {
              resolve({
                node: r.headers['x-lab-node'],
                status: r.statusCode,
                data: r.statusCode === 200 ? JSON.parse(raw) : null,
              });
            } catch (e) {
              reject(e);
            }
          });
        }
      );
      req.once('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  }
  const selected = async (node) =>
    until(async () => {
      const result = await send().catch(() => null);
      return result?.data?.ready === true && result.node === node;
    }, `固定入口未选中 ${node}`);
  await selected(targets[0]);
  return { send, selected, targets };
}
