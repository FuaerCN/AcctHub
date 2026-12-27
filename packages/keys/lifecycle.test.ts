import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decryptVersion, encrypt, keysFor, keyVersions, material, withPlaintext } from './index.ts';

beforeEach(() => {
  for (const [i, name] of ['CARD', 'MFA', 'MAIL'].entries()) {
    vi.stubEnv(`STORE_${name}_KEYS_FILE`, undefined);
    vi.stubEnv(
      `STORE_${name}_KEYS`,
      JSON.stringify({ 1: String(i + 1).repeat(64), 2: String(i + 4).repeat(64) })
    );
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

for (const scope of ['card', 'mfa', 'mail'] as const) {
  it(`${scope} 仅加载指定版本，退出作用域后擦除，另一并发操作不受影响`, async () => {
    expect([...keyVersions(scope)]).toEqual([1, 2]);
    using concurrent = keysFor(scope, 2);
    const borrowed: Buffer[] = [];
    const run = async (fail: boolean) => {
      using keys = keysFor(scope, 2);
      expect(keys.size).toBe(1);
      const b = material(keys, 2);
      borrowed.push(b);
      await Promise.resolve();
      if (fail) throw new Error('中断');
      return encrypt(b, 'binding', '内容');
    };
    const sealed = await run(false);
    await expect(run(true)).rejects.toThrow('中断');
    expect(borrowed).toEqual([Buffer.alloc(32), Buffer.alloc(32)]);
    expect(material(concurrent, 2).some(Boolean)).toBe(true);
    expect(decryptVersion(scope, 2, 'binding', sealed)).toBe('内容');
  });
}
it('后续用途配置重复时，清理已经解码的版本', () => {
  vi.stubEnv('STORE_MAIL_KEYS', process.env.STORE_CARD_KEYS);
  const spy = vi.spyOn(Buffer, 'alloc');
  let error: unknown;
  try {
    keysFor('card');
  } catch (e) {
    error = e;
  }
  const decoded = spy.mock.results.map((r) => r.value);
  spy.mockRestore();
  expect(error).toMatchObject({ message: 'UNAVAILABLE' });
  expect(decoded).toEqual([Buffer.alloc(32), Buffer.alloc(32)]);
});
it('逐行轮换明文用毕擦除，业务错误保留且认证失败绝不交付', () => {
  using keys = keysFor('card');
  const key = material(keys, 1);
  const original = '示例卡密';
  const sealed = encrypt(key, 'tenant', original);
  const borrowed: Buffer[] = [];
  const rotated = withPlaintext(key, 'tenant', sealed, (bytes) => {
    borrowed.push(bytes);
    return encrypt(material(keys, 2), 'tenant', bytes);
  });
  expect(decryptVersion('card', 2, 'tenant', rotated)).toBe(original);
  expect(() =>
    withPlaintext(key, 'tenant', sealed, (bytes) => {
      borrowed.push(bytes);
      throw new Error('CONFLICT');
    })
  ).toThrow('CONFLICT');
  const spy = vi.spyOn(Buffer.prototype, 'fill');
  const read = vi.fn();
  let error: unknown;
  try {
    withPlaintext(key, 'wrong', sealed, read);
  } catch (e) {
    error = e;
  }
  const wiped = spy.mock.contexts.slice();
  spy.mockRestore();
  expect(error).toMatchObject({ message: 'UNAVAILABLE' });
  expect(read).not.toHaveBeenCalled();
  const empty = Buffer.alloc(Buffer.byteLength(original));
  expect(wiped).toContainEqual(empty);
  expect(borrowed).toEqual([empty, empty]);
});
