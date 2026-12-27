import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { confirmInventory, pack, unpack } from './archive-assets.mjs';

const dump = Buffer.from('PGDMP');
const empty = async function* () {
  // 模拟没有私有文件的数据库。
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'acct-archive-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tenant = randomUUID();
  const bytes = Buffer.alloc(192 * 1024 + 1, 42);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const source = join(dir, 'source');
  const target = join(dir, 'target');
  const plain = join(dir, 'plain');
  const folder = join(source, tenant);
  const path = join(folder, digest);
  await mkdir(folder, { recursive: true });
  async function* references() {
    yield tenant + digest;
  }
  const stats = { assets: 0 };
  const save = (refs = references, root = source, max = 64 * 1024 ** 2) =>
    pipeline(pack([dump], refs, root, max, stats), createWriteStream(plain, { mode: 0o600 }));
  return {
    save,
    source,
    target,
    plain,
    bytes,
    path,
    stats,
    references,
    restored: join(target, tenant, digest),
  };
}

test('无文件引用时无需目录，转储边界准确', async (t) => {
  const { save, plain } = await fixture(t);
  await save(empty, null);
  const result = await unpack(plain);
  assert.equal(result.pgBytes, dump.length);
  assert.equal(result.assets, 0);
  await confirmInventory(empty, result.inventory);
});

test('私有文件流式还原，核对数据库清单，拒绝覆盖', async (t) => {
  const { save, target, plain, bytes, path, stats, references, restored } = await fixture(t);
  await writeFile(path, bytes);
  await save();
  assert.equal(stats.assets, 1);
  assert.equal((await readFile(plain)).subarray(0, dump.length).equals(dump), true);
  await assert.rejects(unpack(plain), /ASSET_FILES_DIR/);
  const result = await unpack(plain, target);
  assert.equal(result.pgBytes, dump.length);
  assert.equal(result.assets, 1);
  await confirmInventory(references, result.inventory, target);
  await assert.rejects(confirmInventory(empty, result.inventory), /引用与归档不一致/);
  await assert.rejects(unpack(plain, target), /已存在/);
  assert.deepEqual(await readFile(restored), bytes);
  await writeFile(restored, '介质损坏');
  await assert.rejects(confirmInventory(references, result.inventory, target), /摘要不一致/);
  await rm(restored);
  await assert.rejects(confirmInventory(references, result.inventory, target), /私有文件缺失/);
});

test('打包前拒绝缺失、摘要不匹配、越界文件及超限归档', async (t) => {
  const { save, path, bytes, references, source } = await fixture(t);
  await assert.rejects(save(references, null), /ASSET_FILES_DIR/);
  await assert.rejects(save(), /私有文件缺失/);
  await writeFile(path, '损坏');
  await assert.rejects(save(), /摘要不一致/);
  await truncate(path, 16 * 1024 ** 2 + 1);
  await assert.rejects(save(), /文件大小超出范围/);
  await writeFile(path, bytes);
  await assert.rejects(save(references, source, bytes.length), /归档超过大小上限/);
});

test('文件字节与归档头中的摘要不符时拒绝恢复', async (t) => {
  const { save, path, bytes, target, plain } = await fixture(t);
  await writeFile(path, bytes);
  await save();
  const file = await open(plain, 'r+');
  try {
    await file.write(Buffer.from([0]), 0, 1, dump.length + 104);
  } finally {
    await file.close();
  }
  await assert.rejects(unpack(plain, target), /摘要不一致/);
});
