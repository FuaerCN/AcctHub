import { describe, expect, it } from 'vitest';
import { normalizeResellerCustomerRef } from './reseller.service';

describe('reseller.service 边界输入与 customer_ref 校验', () => {
  it('未传或空白 customer_ref 时回退到代理注册邮箱', () => {
    expect(normalizeResellerCustomerRef(undefined, 'agent@example.com')).toEqual({
      ok: true,
      value: 'agent@example.com',
    });
    expect(normalizeResellerCustomerRef(null, 'agent@example.com')).toEqual({
      ok: true,
      value: 'agent@example.com',
    });
    expect(normalizeResellerCustomerRef('   ', 'agent@example.com')).toEqual({
      ok: true,
      value: 'agent@example.com',
    });
  });

  it('合法邮箱或 B2B 客户参考号正常放行', () => {
    expect(normalizeResellerCustomerRef('  buyer+vip@sub.example.com  ', 'a@b.c')).toEqual({
      ok: true,
      value: 'buyer+vip@sub.example.com',
    });
    expect(normalizeResellerCustomerRef('cust_10086-A:order/2026#1', 'a@b.c')).toEqual({
      ok: true,
      value: 'cust_10086-A:order/2026#1',
    });
  });

  it('拦截非字符串、超长文本、控制字符与危险标签引号', () => {
    expect(normalizeResellerCustomerRef({ nested: true }, 'a@b.c').ok).toBe(false);
    expect(normalizeResellerCustomerRef(12345, 'a@b.c').ok).toBe(false);
    expect(normalizeResellerCustomerRef('a'.repeat(121), 'a@b.c').ok).toBe(false);
    expect(normalizeResellerCustomerRef('ref\r\nBcc:evil@x.com', 'a@b.c').ok).toBe(false);
    expect(normalizeResellerCustomerRef('ref\x00null', 'a@b.c').ok).toBe(false);
    expect(normalizeResellerCustomerRef('<script>alert(1)</script>', 'a@b.c').ok).toBe(false);
    expect(normalizeResellerCustomerRef('cust"onclick=1', 'a@b.c').ok).toBe(false);
  });
});
