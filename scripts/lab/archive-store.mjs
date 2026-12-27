import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { serve } from '@hono/node-server';

// 模拟服务只处理本次合成对象。可推进的时钟只存在于本实验进程。
let advance = 0;
const status = (code) => new Response(null, { status: code });
serve({
  hostname: '0.0.0.0',
  port: 3200,
  async fetch(req) {
    const auth = req.headers.get('authorization');
    const writer = auth === `Bearer ${process.env.ARCHIVE_TOKEN}`,
      reader = auth === `Bearer ${process.env.ARCHIVE_READER}`,
      policy = auth === `Bearer ${process.env.ARCHIVE_POLICY}`;
    const name = new URL(req.url).pathname;
    if (policy && req.method === 'POST' && name === '/clock') {
      const days = Number(await req.text());
      if (!Number.isInteger(days) || days <= advance || days > 36500) return status(400);
      advance = days;
      return status(204);
    }
    if (!/^\/objects\/[0-9a-f-]{36}\.pg\.enc$/.test(name)) return status(404);
    const path = `/tmp/${name.slice(9)}`,
      meta = `${path}.retention`;
    const now = Date.now() + advance * 86400000;
    const ack = (until) => ({ 'X-Archive-Lock': 'immutable', 'X-Archive-Retain-Until': until });
    if (writer && req.method === 'PUT') {
      const bytes = Buffer.from(await req.arrayBuffer());
      if (existsSync(path) || existsSync(meta)) return status(412);
      const until = req.headers.get('X-Archive-Retain-Until');
      if (
        req.headers.get('If-None-Match') !== '*' ||
        req.headers.get('X-Archive-Lock') !== 'immutable' ||
        !(Date.parse(until) > now)
      )
        return status(400);
      // 保留截止时间与密文独立落盘，重启后未写完整的对象不能读取或覆盖。
      writeFileSync(meta, until, { flag: 'wx', mode: 0o600 });
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      return new Response(null, { status: 201, headers: ack(until) });
    }
    if (!existsSync(meta) || !existsSync(path)) return status(404);
    const until = readFileSync(meta, 'utf8');
    if ((reader || writer) && req.method === 'GET')
      return new Response(readFileSync(path), {
        headers: { ...ack(until), 'Content-Type': 'application/octet-stream' },
      });
    if (policy && req.method === 'DELETE') {
      if (!(Date.parse(until) <= now)) return status(423);
      unlinkSync(path);
      return status(204);
    }
    return status(403);
  },
});
