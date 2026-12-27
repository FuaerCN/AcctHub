import assert from 'node:assert/strict';
import { test } from 'node:test';
import { caddyfile } from './store-edge.mjs';

const main = { STORE_ORIGIN: 'https://main.invalid' };

test('主站独立部署，未列出的域名不代理、不重定向', () => {
  const text = caddyfile(main);
  assert.match(text, /strict_sni_host/);
  assert.match(text, /auto_https disable_redirects/);
  assert.match(text, /http:\/\/main\.invalid \{\s+redir https:\/\/main\.invalid\{uri\} 308/);
  assert.match(text, /https:\/\/main\.invalid \{\s+reverse_proxy api:3100 \{\s+header_up Host main\.invalid/);
  assert.match(text, /:80 \{\s+respond 421\s+\}\s+:443 \{\s+respond 421\s+\}/);
  assert.equal(text.match(/reverse_proxy/g).length, 1);
  assert.doesNotMatch(text, /on_demand|\*/);
});

test('多域名按主机名去重、排序，店铺名只传给 API', () => {
  const config = caddyfile({ ...main, SITE_HOSTS: '{"shop.invalid":"other-1","main.invalid":"demo"}' });
  assert.equal(config, caddyfile({ ...main, SITE_HOSTS: '{"shop.invalid":"other-1"}' }));
  assert.equal(config.match(/reverse_proxy/g).length, 2);
  assert.match(config, /header_up Host shop\.invalid/);
  assert.doesNotMatch(config, /demo|other-1/);
});

test('域名或映射不合法时拒绝生成整份配置', () => {
  for (const origin of [
    undefined,
    'http://main.invalid',
    'https://main.invalid/',
    'https://main.invalid:443',
    'https://localhost',
    'https://127.0.0.1',
  ])
    assert.throws(() => caddyfile({ STORE_ORIGIN: origin }));
  for (const name of [
    '*.invalid',
    'SHOP.invalid',
    'shop.invalid.',
    'foo.invalid\n}',
    'foo.invalid:8080',
    'bad_.invalid',
    'a..invalid',
    '-a.invalid',
    '10.0.0.1',
  ])
    assert.throws(() => caddyfile({ ...main, SITE_HOSTS: JSON.stringify({ [name]: 'shop' }) }));
  for (const mapping of ['null', '[]', '{', '{"store.invalid":null}', '{"store.invalid":"BAD"}'])
    assert.throws(() => caddyfile({ ...main, SITE_HOSTS: mapping }));
});
