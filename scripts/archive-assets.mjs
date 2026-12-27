import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const limit = 16 * 1024 ** 2;
const headerSize = 104;
const footerSize = 6;
function requireValid(ok, message) {
  if (!ok) throw new Error(message);
}
function location(key) {
  requireValid(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}[a-f0-9]{64}$/.test(key), '文件引用格式不合法');
  return { tenant: key.slice(0, 36), digest: key.slice(36) };
}
function checkSize(size) {
  requireValid(size > 0 && size <= limit, '私有文件大小超出范围');
}
async function* checked(stream, size, digest) {
  const hash = createHash('sha256');
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    requireValid(total <= size, '私有文件大小变化');
    hash.update(chunk);
    yield chunk;
  }
  requireValid(total === size && hash.digest('hex') === digest, '私有文件摘要不一致或内容缺失');
}
function requireRoot(root) {
  requireValid(root && isAbsolute(root), '数据库引用了私有文件，请指定绝对路径 ASSET_FILES_DIR');
}

// v2 明文按顺序存放 PG 转储、逐项文件和 6 字节转储长度，三者由同一个认证标签保护。
export async function* pack(dump, references, root, maxBytes, stats) {
  let pgBytes = 0;
  for await (const chunk of dump) {
    pgBytes += chunk.length;
    requireValid(pgBytes + footerSize <= maxBytes, '归档超过大小上限');
    yield chunk;
  }
  requireValid(pgBytes > 0, '数据库转储为空');
  let total = pgBytes + footerSize;
  let base;
  for await (const key of references()) {
    const { tenant, digest } = location(key);
    requireRoot(root);
    try {
      base ??= await realpath(root);
      const path = join(base, tenant, digest);
      requireValid((await realpath(path)) === path && (await lstat(path)).isFile(), '私有文件必须为普通文件');
      const file = await open(path, 'r');
      try {
        const info = await file.stat();
        requireValid(info.isFile(), '私有文件必须为普通文件');
        checkSize(info.size);
        total += headerSize + info.size;
        requireValid(total <= maxBytes, '归档超过大小上限');
        const header = Buffer.alloc(headerSize);
        header.write(key);
        header.writeUInt32BE(info.size, 100);
        yield header;
        yield* checked(file.createReadStream(), info.size, digest);
        stats.assets++;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error.code) throw new Error('私有文件缺失或无法读取');
      throw error;
    }
  }
  const footer = Buffer.alloc(footerSize);
  footer.writeUIntBE(pgBytes, 0, footerSize);
  yield footer;
}

async function readAt(file, offset, length) {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await file.read(buffer, done, length - done, offset + done);
    requireValid(bytesRead > 0, '归档内容不完整');
    done += bytesRead;
  }
  return buffer;
}

// 目标必须是全新的私有目录。失败时保留隔离现场，不递归删除运维指定的路径。
export async function unpack(plain, root) {
  const file = await open(plain, 'r');
  try {
    const end = (await file.stat()).size - footerSize;
    requireValid(end > 0, '归档长度无效');
    const pgBytes = (await readAt(file, end, footerSize)).readUIntBE(0, footerSize);
    requireValid(pgBytes > 0 && pgBytes <= end, '数据库转储长度无效');
    const hash = createHash('sha256');
    let previous = '';
    let assets = 0;
    let base;
    for (let pos = pgBytes; pos < end; ) {
      const header = await readAt(file, pos, headerSize);
      const key = header.toString('latin1', 0, 100);
      const { tenant, digest } = location(key);
      const size = header.readUInt32BE(100);
      checkSize(size);
      pos += headerSize;
      requireValid(key > previous && pos + size <= end, '归档文件重复、乱序或不完整');
      if (!base) {
        requireRoot(root);
        try {
          await mkdir(root, { mode: 0o700 });
        } catch {
          throw new Error('文件恢复目标已存在或无法创建，请指定全新目录');
        }
        base = await realpath(root);
      }
      const folder = join(base, tenant);
      if (tenant !== previous.slice(0, 36)) await mkdir(folder, { mode: 0o700 });
      await pipeline(
        checked(createReadStream(plain, { start: pos, end: pos + size - 1 }), size, digest),
        createWriteStream(join(folder, digest), { flags: 'wx', mode: 0o600 })
      );
      hash.update(key);
      previous = key;
      pos += size;
      assets++;
    }
    return { pgBytes, assets, inventory: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

export async function confirmInventory(references, inventory, root) {
  const hash = createHash('sha256');
  let base;
  for await (const key of references()) {
    const { tenant, digest } = location(key);
    requireRoot(root);
    // 数据库恢复后从目标目录回读。仅验证解密流无法发现目标介质写入错误。
    try {
      base ??= await realpath(root);
      const path = join(base, tenant, digest);
      const info = await lstat(path);
      requireValid(info.isFile() && (await realpath(path)) === path, '恢复的私有文件必须为普通文件');
      checkSize(info.size);
      const actual = createHash('sha256');
      for await (const chunk of createReadStream(path, { end: info.size - 1 })) actual.update(chunk);
      requireValid(actual.digest('hex') === digest, '恢复的私有文件摘要不一致');
    } catch (error) {
      if (error.code) throw new Error('恢复的私有文件缺失或无法读取');
      throw error;
    }
    hash.update(key);
  }
  requireValid(hash.digest('hex') === inventory, '恢复库的文件引用与归档不一致');
}
