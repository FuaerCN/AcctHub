import { createHash } from 'node:crypto';

// 两店共用相同内容的旧版本，新版本分店独立。长度跨越多个读缓冲区。
export function sample(slug, version) {
  const bytes = Buffer.alloc(256 * 1024 + 17, version === 1 ? '共享历史内容' : slug);
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
}
