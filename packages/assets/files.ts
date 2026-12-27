import { createHash } from 'node:crypto';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { type Actor, Conflict } from '../store/index.ts';

const limit = 16 * 1024 * 1024;
let reading = 0;

// 存储根由运维挂载。商品名和文件名从不参与磁盘寻址。
export async function readObject(tenant: string, digest: string) {
  const root = process.env.ASSET_FILES_DIR;
  if (!root || !isAbsolute(root) || !/^[0-9a-f-]{36}$/.test(tenant) || !/^[0-9a-f]{64}$/.test(digest))
    throw new Conflict('UNAVAILABLE');
  if (reading >= 2) throw new Conflict('RATE_LIMITED');
  reading++;
  try {
    const path = join(await realpath(root), tenant, digest);
    if ((await realpath(path)) !== path) throw new Conflict('UNAVAILABLE');
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Conflict('INVALID');
      const bytes = new Uint8Array(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) throw new Conflict('UNAVAILABLE');
        offset += bytesRead;
      }
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Conflict('UNAVAILABLE');
      return bytes;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof Conflict) throw error;
    throw new Conflict('UNAVAILABLE');
  } finally {
    reading--;
  }
}

async function permitted(db: Db, { tenant, buyer }: Actor, id: string) {
  const [row] = await db.execute<{
    filename: string;
    digest: string;
    revision: number;
    downloads: number;
  }>(sql`
    SELECT f.filename,f.digest,f.revision,r.downloads FROM purchases p
    JOIN asset_rules r ON r.tenant=p.tenant AND r.sku=p.sku AND r.revision=p.asset_revision
    JOIN LATERAL(SELECT filename,digest,revision FROM asset_rules
      WHERE tenant=p.tenant AND sku=p.sku AND filename IS NOT NULL
       AND (revision=r.revision OR (r.updates AND revision>r.revision))
      ORDER BY revision DESC LIMIT 1) f ON true
    WHERE p.tenant=${tenant} AND p.buyer=${buyer} AND p.id=${id} AND p.channel='store'
      AND p.state='claimed' AND r.filename IS NOT NULL
      AND (r.download_days=0 OR p.finished_at+r.download_days*interval '24 hours'>clock_timestamp())
      AND NOT EXISTS(SELECT FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)
      AND NOT EXISTS(SELECT FROM asset_renewals WHERE tenant=p.tenant AND order_id=p.id)
      AND NOT EXISTS(SELECT FROM seat_terms WHERE tenant=p.tenant AND order_id=p.id AND expires_at<=clock_timestamp())`);
  if (!row) throw new Conflict('UNAVAILABLE');
  return row;
}

let pending = 0;
export async function deliver(db: Db, a: Actor, id: string, requestId: string, digest: string) {
  // 包含等待订单锁的在途文件，避免数据库拥塞时文件在进程内堆积。
  if (pending >= 2) throw new Conflict('RATE_LIMITED');
  pending++;
  try {
    return await download(db, a, id, requestId, digest);
  } finally {
    pending--;
  }
}

async function download(db: Db, a: Actor, id: string, requestId: string, digest: string) {
  const { tenant, buyer } = a;
  const item = await permitted(db, a, id);
  if (item.digest !== digest) throw new Conflict('STALE');
  const [allowance] = await db.execute<{ used: number; retry: boolean }>(sql`SELECT count(*)::int AS used,
    coalesce(bool_or(request_id=${requestId}),false) AS retry FROM asset_downloads WHERE tenant=${tenant} AND order_id=${id}`);
  if (allowance.used >= item.downloads && !allowance.retry) throw new Conflict('UNAVAILABLE');
  // 文件读取和摘要校验期间不持有数据库连接或订单锁。
  const bytes = await readObject(tenant, item.digest);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM purchases WHERE tenant=${tenant} AND buyer=${buyer} AND id=${id} FOR UPDATE`
    );
    const latest = await permitted(tx, a, id);
    if (latest.revision !== item.revision) throw new Conflict('STALE');
    const [prior] = await tx.execute<{
      recent: boolean;
      revision: number;
    }>(sql`SELECT revision,started_at>clock_timestamp()-interval '2 minutes' AS recent
      FROM asset_downloads WHERE tenant=${tenant} AND order_id=${id} AND request_id=${requestId}`);
    if (prior) {
      if (!prior.recent || prior.revision !== item.revision) throw new Conflict('STALE');
    } else {
      const added = await tx.execute(sql`INSERT INTO asset_downloads(tenant,order_id,request_id,revision)
        SELECT ${tenant},${id},${requestId},${item.revision}
        WHERE (SELECT count(*) FROM asset_downloads WHERE tenant=${tenant} AND order_id=${id})<${item.downloads}
        RETURNING request_id`);
      if (!added.length) throw new Conflict('UNAVAILABLE');
    }
    return { bytes, filename: item.filename };
  });
}
