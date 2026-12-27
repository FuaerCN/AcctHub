import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { serve } from '@hono/node-server';

serve({
  hostname: '0.0.0.0',
  port: 3200,
  async fetch(req) {
    if (req.headers.get('authorization') !== `Bearer ${process.env.ARCHIVE_TOKEN}`)
      return new Response(null, { status: 403 });
    const name = new URL(req.url).pathname;
    if (!/^\/objects\/[0-9a-f-]{36}\.pg\.enc$/.test(name)) return new Response(null, { status: 404 });
    const path = `/tmp/${name.slice(9)}`;
    if (req.method === 'PUT' && req.headers.get('if-none-match') === '*') {
      const bytes = Buffer.from(await req.arrayBuffer());
      if (existsSync(path)) return new Response(null, { status: 412 });
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      return new Response(null, { status: 201 });
    }
    if (req.method === 'GET' && existsSync(path))
      return new Response(readFileSync(path), { headers: { 'Content-Type': 'application/octet-stream' } });
    return new Response(null, { status: 404 });
  },
});
