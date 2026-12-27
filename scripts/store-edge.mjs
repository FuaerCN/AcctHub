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

export function caddyfile({ STORE_ORIGIN: origin, SITE_HOSTS: mapping }) {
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
  reverse_proxy api:3100 {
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
