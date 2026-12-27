import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { check, type Gateway } from './index.ts';

// 定时只查询已关联的收银单。创建响应未知时仅允许用户原请求号重试或凭签名通知确认。
export async function recoverTopups(db: Db, provider: Gateway) {
  const batch = await db.execute<{
    tenant: string;
    buyer: string;
    id: string;
    attempts: number;
    session_id: string | null;
  }>(sql`
 with due as (select id from topups where tenant=${provider.tenant} and merchant=${provider.merchant} and live=${provider.live} and state in ('pending','unknown')
 and not review_needed and next_check<=clock_timestamp() order by next_check,id limit 8 for update skip locked)
 update topups t set next_check=clock_timestamp()+interval '2 minutes',attempts=attempts+1
 from due where t.id=due.id returning t.id,t.tenant,t.buyer,t.attempts,t.session_id`);
  const outcomes = await Promise.allSettled(
    batch.map(async (row) => {
      let failed = false;
      if (row.session_id) {
        try {
          await check(db, provider, row, row.id);
        } catch {
          failed = true;
        }
      }
      const [updated] = await db.execute(sql`update topups set
 next_check=clock_timestamp()+ interval '1 minute' * least(30,attempts),
 review_needed=(session_id is null and created_at<clock_timestamp()-interval '1 hour') or created_at<clock_timestamp()-interval '48 hours'
 where id=${row.id} and state in ('pending','unknown') and attempts=${row.attempts} returning review_needed`);
      if (updated?.review_needed || failed)
        console.error(
          JSON.stringify({ task: 'topup', id: row.id, review: updated?.review_needed === true, failed })
        );
    })
  );
  if (outcomes.some((o) => o.status === 'rejected')) throw new Error('充值补查未完成');
  return batch.length;
}
