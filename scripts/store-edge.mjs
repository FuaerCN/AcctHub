import { renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';

function domain(name) {
  if (
    name.length > 253 ||
    !name.includes('.') ||
    !/[a-z]/.test(name.split('.').at(-1)) ||
    !name.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) ||
    isIP(name) ||
    !URL.canParse(`https://${name}`) ||
    new URL(`https://${name}`).hostname !== name
  )
    throw new Error('域名须为小写完整 DNS 名称');
  return name;
}

// 后端由部署方配置，保持显式顺序。只允许私网中的主机名或 IPv4 加端口。
function endpoints(raw) {
  const nodes = JSON.parse(raw || '["api:3100"]');
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 16 || new Set(nodes).size !== nodes.length)
    throw new Error('API 节点列表无效');
  for (const node of nodes) {
    const m = typeof node === 'string' && /^([a-z0-9.-]+):([1-9]\d{0,4})$/.exec(node);
    if (
      !m ||
      Number(m[2]) > 65535 ||
      m[1].length > 253 ||
      (!isIP(m[1]) &&
        (!/[a-z]/.test(m[1]) ||
          !m[1].split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))))
    )
      throw new Error('API 节点地址无效');
  }
  return nodes;
}
export function caddyfile({ STORE_ORIGIN: origin, SITE_HOSTS: mapping, STORE_API_NODES }) {
  const nodes = endpoints(STORE_API_NODES);
  const policy =
    nodes.length > 1
      ? `
    lb_policy first
    health_uri /readyz
    health_status 200
    health_interval 2s
    health_timeout 1500ms`
      : '';
  if (!origin || !URL.canParse(origin) || origin !== `https://${new URL(origin).hostname}`)
    throw new Error('STORE_ORIGIN 必须为 HTTPS 源，不含端口、路径或尾斜杠');
  const hosts = new Set([domain(new URL(origin).hostname)]);
  const entries = JSON.parse(mapping || '{}');
  if (!entries || typeof entries !== 'object' || Array.isArray(entries))
    throw new Error('SITE_HOSTS 必须为域名到店铺标识的 JSON 对象');
  for (const [host, slug] of Object.entries(entries)) {
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(slug))
      throw new Error('店铺标识不合法');
    hosts.add(domain(host));
  }
  // 仅显式主机名触发证书自动管理，未知 Host 不参与重定向或代理。
  const sites = [...hosts].sort().map(
    (host) => `http://${host} {
  redir https://${host}{uri} 308
}

https://${host} {
  reverse_proxy ${nodes.join(' ')} {${policy}
    header_up Host ${host}
    header_up X-AcctHub-Client-IP {remote_host}
  }
}`
  );
  return `{
  admin off
  auto_https disable_redirects
  servers {
    strict_sni_host
  }
}

${sites.join('\n\n')}

:80 {
  respond 421
}

:443 {
  respond 421
}
`;
}

if (import.meta.main) {
  const config = caddyfile(process.env);
  const output = process.argv[2];
  if (!output) process.stdout.write(config);
  else {
    writeFileSync(`${output}.tmp`, config);
    renameSync(`${output}.tmp`, output);
  }
}
