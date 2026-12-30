import { setTimeout as delay } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { dispatchRestock } from '../../packages/content/index.ts';
import { verifyAtStartup } from '../../packages/database/availability.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { reconcilePayouts } from '../../packages/finance/payout.ts';
import { claimAutomaticRefunds } from '../../packages/finance/refund-routing.ts';
import { runSentinel } from '../../packages/finance/sentinel.ts';
import { pullStatements } from '../../packages/finance/statements.ts';
import { expireGroups } from '../../packages/group/index.ts';
import { dispatchHooks } from '../../packages/hooks/index.ts';
import { schedule } from '../../packages/jobs/schedule.ts';
import { dueTenants, processNext } from '../../packages/jobs/timeline.ts';
import { verifyDataKeys } from '../../packages/keys/index.ts';
import { queueAlerts } from '../../packages/mail/alerts.ts';
import { drainMail } from '../../packages/mail/index.ts';
import { dispatchIntegrations } from '../../packages/mail/integrations.ts';
import { expireVisits } from '../../packages/operations/desk-analysis.ts';
import { dispatchPrices } from '../../packages/operations/notifications.ts';
import { gateways } from '../../packages/payments/index.ts';
import { recoverTopups } from '../../packages/payments/recover.ts';
import { channelGateways, channelReturn, recoverChannelReturns } from '../../packages/returns/channels.ts';
import { recoverReturns, start } from '../../packages/returns/index.ts';
import { recoverPartialRefunds } from '../../packages/returns/partial.ts';
import { dispatchExpiry } from '../../packages/seats/index.ts';
import { runListings } from '../../packages/sites/batch.ts';
import { expireCheckouts } from '../../packages/store/checkout.ts';
import { purgeForms } from '../../packages/store/forms.ts';
import { expireBatches } from '../../packages/store/supply.ts';
import { applyDuePrices } from '../../packages/store/supply-price.ts';
import { recoverDue } from '../../packages/upstream/index.ts';
import { networks } from '../../packages/usdt/index.ts';
import { pollUsdt } from '../../packages/usdt/poll.ts';
import { refund } from '../../packages/usdt/returns.ts';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('缺少 DATABASE_URL');
const client = postgres(url, { max: 6, connect_timeout: 5, connection: { statement_timeout: 15000 } });
const root = drizzle(client);
const db = platformDatabase(root);
const scoped = tenantDatabase(root);
try {
  await verifyAtStartup(async () => {
    await verifyDataKeys(db, 'mail');
  });
} catch {
  await client.end();
  throw new Error('无法确认邮件密钥版本，请核对密钥环和数据库迁移');
}
const controller = new AbortController();
const providers = gateways();
const channels = channelGateways();
async function submitRefunds() {
  const rows = await claimAutomaticRefunds(db);
  for (const row of rows) {
    if (controller.signal.aborted) return;
    const actor = { tenant: row.tenant, buyer: row.buyer, role: 'admin' as const };
    const reason = '按照店铺退款策略原路退回';
    try {
      await withTenant(row.tenant, async () => {
        if (row.provider === 'usdt') return refund(scoped, actor, row.receipt, networks());
        if (row.provider === 'stripe') {
          const gateway = providers.find((p) => p.tenant === row.tenant);
          if (!gateway) throw new Error('未配置退款渠道');
          return start(scoped, gateway, actor, row.receipt, reason);
        }
        return channelReturn(
          scoped,
          channels.filter((c) => c.tenant === row.tenant && c.provider === row.provider),
          actor,
          row.receipt,
          reason
        );
      });
    } catch {
      console.error(
        JSON.stringify({ task: 'automatic-refunds', provider: row.provider, result: 'unconfirmed' })
      );
    }
  }
}
const loops = [
  schedule('visits', 3600000, controller.signal, () => expireVisits(db)),
  schedule('listings', 15000, controller.signal, () => runListings(db)),
  schedule('upstream-recovery', 15000, controller.signal, () => recoverDue(db)),
  schedule('integrations', 5000, controller.signal, () => dispatchIntegrations(db)),
  schedule('automatic-refunds', 60000, controller.signal, submitRefunds),
  schedule('prices', 30000, controller.signal, () => dispatchPrices(db)),
  schedule('forms', 600000, controller.signal, () => purgeForms(db)),
  schedule('batch-expiry', 60000, controller.signal, () => expireBatches(db)),
  schedule('supply-prices', 15000, controller.signal, () => applyDuePrices(db)),
  schedule('checkouts', 10000, controller.signal, () => expireCheckouts(db)),
  schedule('payouts', 60000, controller.signal, () => reconcilePayouts(db)),
  schedule('statements', 3600000, controller.signal, () => pullStatements(db)),
  schedule('usdt', 30000, controller.signal, () => pollUsdt(db)),
  schedule('alerts', 30000, controller.signal, () => queueAlerts(db)),
  schedule('partial-returns', 60000, controller.signal, () => recoverPartialRefunds(db, providers, channels)),
  schedule('channel-returns', 60000, controller.signal, () => recoverChannelReturns(db, channels)),
  schedule('expiry', 60000, controller.signal, () => dispatchExpiry(db)),
  schedule('hooks', 5000, controller.signal, () => dispatchHooks(db)),
  schedule('restock', 15000, controller.signal, () => dispatchRestock(db)),
  schedule('mail', 5000, controller.signal, () => drainMail(db)),
  schedule('groups', 15000, controller.signal, () => expireGroups(db)),
  schedule('finance', 900000, controller.signal, async () => {
    const status = await runSentinel(db);
    if (status.alerts) console.error(JSON.stringify({ task: 'finance', ...status }));
  }),
];
for (const provider of providers) {
  loops.push(
    schedule('stripe-returns', 60000, controller.signal, () =>
      withTenant(provider.tenant, () => recoverReturns(scoped, provider))
    )
  );
  loops.push(
    schedule('topup', 30000, controller.signal, () =>
      withTenant(provider.tenant, () => recoverTopups(scoped, provider))
    )
  );
}
let stopping = false;
function stop() {
  stopping = true;
  controller.abort();
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);

try {
  while (!stopping) {
    let idle = true;
    try {
      for (const tenant of await dueTenants(db)) {
        if (stopping) break;
        const result = await withTenant(tenant, () => processNext(scoped, tenant));
        if (result !== 'empty') idle = false;
        if (result === 'dead' || result === 'failed')
          console.error(JSON.stringify({ task: 'timeline', result }));
      }
    } catch {
      console.error(JSON.stringify({ task: 'timeline', result: 'poll_failed' }));
      idle = true;
    }
    if (idle && !stopping) await delay(1000);
  }
} finally {
  controller.abort();
  await Promise.allSettled(loops);
  await client.end({ timeout: 5 });
}
