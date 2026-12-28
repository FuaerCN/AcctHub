import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientAddress, networkPolicy } from '../apps/api/network.ts';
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
  assert.equal(config.match(/header_up X-AcctHub-Client-IP \{remote_host\}/g).length, 2);
  assert.match(config, /header_up Host shop\.invalid/);
  assert.doesNotMatch(config, /demo|other-1/);
});

test('直连按连接地址执行单个地址和 IPv4、IPv6 网段策略', () => {
  const request = new Request('https://main.invalid/api/site');
  assert.equal(networkPolicy({})(request, '192.0.2.15'), true);
  const allows = networkPolicy({ STORE_DENY_CIDRS: '192.0.2.15, 198.51.100.0/24, 2001:db8:1::/48' });
  assert.equal(allows(request, '192.0.2.15'), false);
  assert.equal(allows(request, '::ffff:198.51.100.6'), false);
  assert.equal(allows(request, '2001:db8:1::23'), false);
  assert.equal(allows(request, '2001:db8:2::23'), true);
});

test('由指定 Caddy 入口传入单个真实来源，健康检查与支付回执正常进入渠道处理', () => {
  const allows = networkPolicy({ STORE_DENY_CIDRS: '192.0.2.0/24', STORE_EDGE_PROXY_IP: '172.30.248.2' });
  function accepts(address, path, method = 'GET') {
    return allows(
      new Request(`https://main.invalid${path}`, { method, headers: { 'X-AcctHub-Client-IP': address } }),
      '172.30.248.2'
    );
  }
  assert.equal(accepts('198.51.100.7', '/api/site'), true);
  assert.equal(accepts('192.0.2.7', '/api/site'), false);
  assert.equal(accepts('192.0.2.7', '/readyz'), true);
  assert.equal(accepts('192.0.2.7', '/api/webhooks/epay/demo'), true);
  assert.equal(accepts('192.0.2.7', '/api/webhooks/stripe/demo', 'POST'), true);
  assert.equal(accepts('192.0.2.7', '/api/webhooks/alipay/demo', 'POST'), true);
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

test('多节点按显式次序选择就绪实例，不为交易请求设置重试', () => {
  const config = caddyfile({
    ...main,
    STORE_API_NODES: '["api-a:3100","10.0.0.2:3100","api-b.internal:8080"]',
  });
  assert.match(config, /reverse_proxy api-a:3100 10\.0\.0\.2:3100 api-b\.internal:8080/);
  assert.match(config, /lb_policy first\s+health_uri \/readyz/);
  assert.doesNotMatch(config, /lb_retries|lb_try_duration/);
  for (const nodes of [
    [],
    ['api:1', 'api:1'],
    ['api:65536'],
    ['https://site:3100'],
    ['api:0'],
    [false],
    ['a..b:99'],
  ])
    assert.throws(() => caddyfile({ ...main, STORE_API_NODES: JSON.stringify(nodes) }));
});

test('即使没有全局黑名单，也只有配置的代理可提供分销来源地址', () => {
  const check = networkPolicy({ STORE_EDGE_PROXY_IP: '192.0.2.3' });
  const req = new Request('https://main.invalid/api/reseller/v1/products', {
    headers: { 'X-AcctHub-Client-IP': '192.0.2.7' },
  });
  check(req, '::ffff:192.0.2.1');
  assert.equal(clientAddress(req), '192.0.2.1');
  check(req, '192.0.2.3');
  assert.equal(clientAddress(req), '192.0.2.7');
  check(req);
  assert.equal(clientAddress(req), undefined);
});
