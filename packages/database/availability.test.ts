import { expect, it } from 'vitest';
import { unavailable, verifyAtStartup } from './availability.ts';

it('识别数据库驱动和包装错误，保留约束与权限错误', () => {
  for (const code of ['25006', '08006', '57P01', 'CONNECTION_CLOSED', 'ECONNRESET']) {
    const cause = Object.assign(new Error(), { code });
    expect(unavailable(cause)).toBe(true);
    expect(unavailable(new Error('查询失败', { cause }))).toBe(true);
  }
  for (const code of ['23505', '28P01', '42501'])
    expect(unavailable(Object.assign(new Error(), { code }))).toBe(false);
});
it('启动时密钥校验失败不重复尝试', async () => {
  let attempts = 0;
  const error = new Error('密钥不匹配');
  await expect(
    verifyAtStartup(async () => {
      attempts++;
      throw error;
    })
  ).rejects.toBe(error);
  expect(attempts).toBe(1);
});
