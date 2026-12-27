// 使用只读应用，运行前在进程环境中注入商店地址和应用密钥。
const root = new URL(process.env.ACCTHUB_ORIGIN ?? 'http://127.0.0.1:3100');
if (root.protocol !== 'https:' && !(root.protocol === 'http:' && root.hostname === '127.0.0.1'))
  throw new Error('非本机地址必须使用 HTTPS');
const key = process.env.ACCTHUB_APP_KEY;
if (!key) throw new Error('缺少应用密钥');
const response = await fetch(new URL('/api/open/v1/products', root), {
  headers: { Authorization: `Bearer ${key}` },
  signal: AbortSignal.timeout(10000),
  redirect: 'error',
});
if (!response.ok) throw new Error(`请求失败，状态码 ${response.status}`);
const result: unknown = await response.json();
if (!result || typeof result !== 'object' || !('products' in result) || !Array.isArray(result.products))
  throw new Error('目录格式异常');
console.info('可见商品数', result.products.length);

export {};
