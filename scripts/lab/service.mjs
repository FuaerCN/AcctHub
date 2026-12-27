import { serve } from '@hono/node-server';

const { handle } = await import(`./${process.argv[2]}.mjs`);
const config = JSON.parse(process.env.PROVIDER_CONFIG);
serve({
  hostname: '0.0.0.0',
  port: 3200,
  async fetch(request) {
    try {
      const target = new URL(request.url);
      target.protocol = 'https:';
      const response = await handle(new Request(target, request), config);
      if (!(response instanceof Response)) throw new Error();
      return response;
    } catch (error) {
      console.error('模拟服务请求失败', error.name, new URL(request.url).pathname);
      return new Response('模拟服务请求失败', { status: 500 });
    }
  },
});
