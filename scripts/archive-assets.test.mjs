import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { confirmInventory, pack, unpack } from './archive-assets.mjs';
import { select } from './archive-review.mjs';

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

test('归档台账只抽取保留期足够的对象，最新优先且不重复', () => {
  const now = Date.parse('2030-01-01T00:00:00.000Z');
  const records = [1, 15, 100, 365, 0].map((days) => ({
    id: randomUUID(),
    sha256: 'a'.repeat(64),
    retainUntil: new Date(now + days * 86400000).toISOString(),
  }));
  const lines = records.map((entry) => JSON.stringify(entry));
  const input = lines.join('\n');
  assert.deepEqual(select(input, now, 0, 1), { count: 4, selected: [records[3]] });
  assert.deepEqual(select(input, now, 15, 10), { count: 2, selected: [records[3], records[2]] });
  const result = select(input, now, 0, 3);
  assert.equal(new Set(result.selected.map((entry) => entry.id)).size, 3);
  assert.throws(() => select(input, now, 365, 1), /无满足/);
  assert.throws(() => select(`${input}\n${lines[0]}`, now, 0, 2), /重复/);
  assert.throws(() => select(`${input}\n{`, now, 0, 2), /完整 JSON/);
  assert.throws(() => select('{"id":"x"}', now, 0, 2), /摘要/);
});

test('重复调度时在访问网络或 Docker 之前拒绝，不移除持有者的锁', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'acct-archive-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [task, command] of [
    ['review', 'scripts/archive-review.mjs'],
    ['drill', 'scripts/lab/archive.mjs'],
  ]) {
    const lock = join(dir, `accthub-archive-${task}.lock`);
    await writeFile(lock, '已有任务');
    const result = spawnSync(process.execPath, [command], {
      env: { TMPDIR: dir, TEMP: dir, TMP: dir, SystemRoot: process.env.SystemRoot },
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /已有任务或遗留锁/);
    assert.equal(await readFile(lock, 'utf8'), '已有任务');
  }
});
