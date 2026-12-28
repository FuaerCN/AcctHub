import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { ensure } from './model.mjs';

const signature = Buffer.from('AcctHubShop01');
const limit = 16 * 1024 ** 3;
const tagBytes = 16;

export async function encodeFile(path, tenant, key, parts) {
  const iv = randomBytes(12);
  const header = Buffer.concat([signature, iv]);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.concat([header, Buffer.from(tenant)]));
  async function* encrypt() {
    yield header;
    let total = 0;
    for await (const chunk of parts) {
      total += chunk.length;
      ensure(total <= limit, '归档过大');
      yield cipher.update(chunk);
    }
    yield cipher.final();
    yield cipher.getAuthTag();
  }
  const draft = `${path}.${randomBytes(12).toString('hex')}.part`;
  const file = await open(draft, 'wx', 0o600);
  try {
    await pipeline(encrypt(), file.createWriteStream());
    await link(draft, path);
  } finally {
    await file.close();
    await unlink(draft);
  }
}

// 认证完成前不解析、不执行归档内的内容。临时文件由调用者在 finally 中清理。
export async function decodeFile(path, tenant, key, plain) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    const header = Buffer.alloc(signature.length + 12);
    const tag = Buffer.alloc(tagBytes);
    const end = stat.size - tagBytes;
    ensure(stat.isFile() && end > header.length && end - header.length <= limit, '无效的单店迁移文件');
    ensure(
      (await file.read(header, 0, header.length, 0)).bytesRead === header.length &&
        header.subarray(0, signature.length).equals(signature),
      '格式错误'
    );
    ensure((await file.read(tag, 0, tag.length, end)).bytesRead === tag.length, '缺少认证标签');
    const cipher = createDecipheriv('aes-256-gcm', key, header.subarray(signature.length));
    cipher.setAAD(Buffer.concat([header, Buffer.from(tenant)]));
    cipher.setAuthTag(tag);
    await pipeline(
      file.createReadStream({ start: header.length, end: end - 1 }),
      cipher,
      createWriteStream(plain, { flags: 'wx', mode: 0o600 })
    );
  } finally {
    await file.close();
  }
}
