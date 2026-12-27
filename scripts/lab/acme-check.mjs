import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { get } from 'node:https';
import { setTimeout as wait } from 'node:timers/promises';

function check(url, ca) {
  return new Promise((resolve, reject) => {
    const req = get(url, { ca, agent: false, signal: AbortSignal.timeout(4000) }, (res) => {
      const certificate = res.socket.getPeerCertificate();
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (s) => {
        body += s;
      });
      res.once('error', reject);
      res.once('end', () => resolve({ body, certificate, status: res.statusCode }));
    });
    req.once('error', reject);
  });
}
const root = await check('https://pebble:15000/roots/0', readFileSync('/pebble.pem'));
assert.equal(root.status, 200);
const observe = () => check('https://shop.example.org/readyz', root.body);
let first;
for (let i = 0; i < 45; i++) {
  try {
    first = await observe();
    break;
  } catch {
    await wait(1000);
  }
}
assert.equal(first?.status, 200, '证书未签发');
assert.equal(first.body, 'ok');
const expiry = Date.parse(first.certificate.valid_to);
assert(expiry - Date.now() <= 95000);
let renewed = false;
for (let n = 0; n < 100 && Date.now() < expiry; n++) {
  await wait(1000);
  const next = await observe();
  assert.equal(next.status, 200);
  assert.equal(next.body, 'ok');
  if (first.certificate.serialNumber !== next.certificate.serialNumber) {
    assert(Date.parse(next.certificate.valid_to) > expiry);
    assert(Date.now() < expiry);
    renewed = true;
    console.log('独立 ACME 域名验证、签发和到期前续期通过，轮询次数', n + 1);
    break;
  }
}
assert(renewed, '未在旧证书到期前切换');
