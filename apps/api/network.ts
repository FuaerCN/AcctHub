import { BlockList, isIP } from 'node:net';

// 只记录经连接对端校验的地址，供分销 API 在鉴权事务内检查。
const addresses = new WeakMap<Request, string>();
export function clientAddress(request: Request) {
  return addresses.get(request);
}
function family(address: string) {
  if (address.includes('%')) return null;
  const version = isIP(address);
  return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : null;
}
function exempt(request: Request) {
  const { pathname } = new URL(request.url);
  if (request.method === 'GET')
    return pathname === '/readyz' || /^\/api\/webhooks\/epay\/[^/]+(?:\/return)?$/.test(pathname);
  return request.method === 'POST' && /^\/api\/webhooks\/(?:stripe|alipay)\/[^/]+$/.test(pathname);
}

// 配置只在启动时解析一次。代理来源由连接对端确定，转发链不参与判定。
export function networkPolicy(
  { STORE_DENY_CIDRS: raw, STORE_EDGE_PROXY_IP: edge }: NodeJS.ProcessEnv = process.env
) {
  const rules = new BlockList();
  const proxy = new BlockList();
  if (edge) {
    const type = family(edge);
    if (!type) throw new Error('STORE_EDGE_PROXY_IP 必须是单个代理 IP');
    proxy.addAddress(edge, type);
  }
  const restricted = !!raw?.trim();
  for (const part of restricted && raw ? raw.split(',') : []) {
    const [address, prefix, ...rest] = part.trim().split('/');
    const type = family(address);
    if (!type || rest.length) throw new Error('STORE_DENY_CIDRS 地址无效');
    if (prefix === undefined) rules.addAddress(address, type);
    else {
      if (!/^(0|[1-9]\d{0,2})$/.test(prefix) || Number(prefix) > (type === 'ipv4' ? 32 : 128))
        throw new Error('STORE_DENY_CIDRS 前缀无效');
      rules.addSubnet(address, Number(prefix), type);
    }
  }
  return (request: Request, peer?: string) => {
    if (exempt(request)) return true;
    addresses.delete(request);
    if (!peer) return !restricted;
    const type = family(peer);
    if (!type) return !restricted;
    const address = proxy.check(peer, type) ? request.headers.get('X-AcctHub-Client-IP') : peer;
    if (!address) return !restricted;
    const client = family(address);
    if (client) addresses.set(request, address.replace(/^::ffff:(?=\d+\.)/i, ''));
    return !restricted || (!!client && !rules.check(address, client));
  };
}
