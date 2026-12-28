import { accountApi } from '../../apps/web/classic/src/api/account.api';
import { subscribeAuthChanges } from '../../apps/web/classic/src/api/http';
import type { TotpVaultItem } from '../../apps/web/classic/src/types';

const items = new Map<string, TotpVaultItem>();
subscribeAuthChanges(() => items.clear());
function item(v: Parameters<typeof accountApi.totpVaultAdd>[0]) {
  return {
    id: crypto.randomUUID(),
    issuer: v.issuer ?? '',
    account_name: v.account_name ?? '',
    secret: v.secret,
    digits: v.digits ?? 6,
    period: v.period ?? 30,
  };
}
const demo: Partial<typeof accountApi> = {
  async totpVaultList() {
    return { items: [...items.values()] };
  },
  async totpVaultAdd(input) {
    const row = item(input);
    items.set(row.id, row);
    return { ok: true, item: row };
  },
  async totpVaultBatch(input) {
    const rows = input.map((v) => {
      if (!v.secret) throw new Error('INVALID');
      return item({ ...v, secret: v.secret });
    });
    for (const row of rows) items.set(row.id, row);
    return { ok: true, imported: rows.length };
  },
  async totpVaultDelete(id) {
    return { ok: items.delete(id) };
  },
};
Object.assign(accountApi, demo);
