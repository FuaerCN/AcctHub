import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { assignPlan, feeSettings, saveFeeRule } from '../../api/fees';
import { getAuthScope } from '../../api/http';
import { useFeeText } from '../../i18n/fees';
import { useAdminAgentsI18n } from '../../i18n/namespaces/admin-agents';

function decimal(value: string | number) {
  const n = BigInt(value);
  return `${n / 100n}.${String(n % 100n).padStart(2, '0')}`;
}
function minor(form: FormData, name: string) {
  const s = String(form.get(name)).trim();
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(s)) return null;
  const [whole, fraction = ''] = s.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
const input = 'acct-input mt-1 w-full min-w-0';
const group = 'grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3';
const options = ['base', 'plan', 'shop', 'product', 'assign'] as const;

export function AdminFees({ showToast }: { showToast: (s: string) => void }) {
  const t = useFeeText();
  const aa = useAdminAgentsI18n();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState('base');
  const [shop, setShop] = useState('');
  const [item, setItem] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const plansId = useId();
  const { data, refetch, isFetching, isError } = useQuery({
    queryKey: ['platform-fees', getAuthScope()],
    queryFn: feeSettings,
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const plans = new Set(
    [...(data?.rules ?? []), ...(data?.shops ?? [])].flatMap((r) => (r.plan ? [r.plan] : []))
  );
  const selectShop = ['shop', 'product', 'assign'].includes(scope);
  const branch = selectShop ? shop : null;
  const match = data?.shops.find((s) => s.branch === branch);
  const plan = scope === 'plan' ? name.trim() : null;
  const sku = scope === 'product' ? item : null;
  const rule = data?.rules.find((r) => r.plan === plan && r.branch === branch && r.sku === sku);
  const ready =
    data &&
    (!selectShop || match) &&
    (scope !== 'plan' || plan) &&
    (scope !== 'product' || data.items.some((i) => i.branch === branch && i.sku === sku));
  const save = async (form: FormData) => {
    if (!ready || sending.current) return;
    setError('');
    sending.current = true;
    setBusy(true);
    try {
      if (scope === 'assign' && match) {
        await assignPlan(match.branch, String(form.get('assignment')).trim() || null);
      } else {
        const fixed = minor(form, 'fixed'),
          bps = minor(form, 'bps'),
          cap = form.get('cap') ? minor(form, 'cap') : null;
        if (fixed === null || bps === null || bps > 10000n || (form.get('cap') && !cap)) {
          setError(t.invalid);
          return;
        }
        await saveFeeRule({
          branch,
          sku,
          plan,
          fixed: String(fixed),
          bps: Number(bps),
          cap: cap === null ? null : String(cap),
          productLimit: form.get('productLimit') ? Number(form.get('productLimit')) : null,
          staffLimit: form.get('staffLimit') ? Number(form.get('staffLimit')) : null,
          allowUpstream: !plan || form.has('allowUpstream'),
          enabled: form.has('enabled'),
          revision: rule?.revision ?? 0,
        });
      }
      showToast(t.saved);
      await refetch();
    } catch {
      setError(t.failed);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  return (
    <details
      data-platform-fees=""
      className="paper-card rounded-2xl p-6 text-xs"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="font-editorial text-xl font-semibold cursor-pointer">{t.title}</summary>
      <p className="mt-2 mb-4" style={{ color: 'var(--ink-muted)' }}>
        {t.hint}
      </p>
      <datalist id={plansId}>
        {[...plans].map((label) => (
          <option key={label} value={label}>
            {label}
          </option>
        ))}
      </datalist>
      {data && (
        <fieldset className={group} disabled={busy}>
          <label className="min-w-0">
            {t.scope}
            <select
              className={input}
              value={scope}
              onChange={(e) => {
                setScope(e.target.value);
                setError('');
              }}
            >
              {options.map((o) => (
                <option key={o} value={o}>
                  {t[o]}
                </option>
              ))}
            </select>
          </label>
          {selectShop && (
            <label className="min-w-0">
              {t.shop}
              <select
                value={shop}
                className={input}
                onChange={(e) => {
                  setShop(e.target.value);
                  setItem('');
                  setError('');
                }}
              >
                <option value="">—</option>
                {data.shops.map((s) => (
                  <option key={s.branch} value={s.branch}>
                    {s.slug}
                    {s.plan ? ` · ${s.plan}` : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          {scope === 'product' && (
            <label className="min-w-0">
              {t.product}
              <select
                value={item}
                className={input}
                disabled={!match}
                onChange={(e) => {
                  setItem(e.target.value);
                  setError('');
                }}
              >
                <option value="">—</option>
                {data.items
                  .filter((i) => i.branch === shop)
                  .map((i) => (
                    <option key={i.sku} value={i.sku}>
                      {i.title} · {i.sku.slice(0, 8)}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {scope === 'plan' && (
            <label className="min-w-0">
              {t.plan}
              <input
                className={input}
                maxLength={64}
                list={plansId}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError('');
                }}
              />
            </label>
          )}
        </fieldset>
      )}
      {ready && (
        <form
          key={JSON.stringify([scope, plan, branch, sku, rule?.revision, match?.plan])}
          className="mt-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save(new FormData(e.currentTarget));
          }}
        >
          <fieldset className={group} disabled={busy || isFetching || isError}>
            {scope === 'assign' ? (
              <label>
                {t.plan}
                <input
                  name="assignment"
                  className={input}
                  list={plansId}
                  maxLength={64}
                  placeholder={t.remove}
                  defaultValue={match?.plan ?? ''}
                />
              </label>
            ) : (
              <>
                {scope === 'plan' && (
                  <>
                    <label>
                      {t.productLimit}
                      <input
                        className={input}
                        name="productLimit"
                        type="number"
                        min={0}
                        max={1000000}
                        defaultValue={rule?.productLimit ?? ''}
                      />
                    </label>
                    <label>
                      {t.staffLimit}
                      <input
                        className={input}
                        name="staffLimit"
                        type="number"
                        min={0}
                        max={1000000}
                        defaultValue={rule?.staffLimit ?? ''}
                      />
                    </label>
                    <label>
                      <input
                        name="allowUpstream"
                        type="checkbox"
                        defaultChecked={rule?.allowUpstream ?? true}
                      />{' '}
                      {t.allowUpstream}
                    </label>
                  </>
                )}
                <label>
                  {t.fixed}
                  <input
                    name="fixed"
                    className={input}
                    type="number"
                    min="0"
                    max="9999999999.99"
                    step="0.01"
                    defaultValue={decimal(rule?.fixed ?? 0)}
                    required
                  />
                </label>
                <label>
                  {t.rate}
                  <input
                    name="bps"
                    className={input}
                    type="number"
                    min="0"
                    max="100"
                    step="0.01"
                    defaultValue={decimal(rule?.bps ?? 0)}
                    required
                  />
                </label>
                <label>
                  {t.cap}
                  <input
                    name="cap"
                    className={input}
                    type="number"
                    min="0.01"
                    max="9999999999.99"
                    step="0.01"
                    placeholder={t.none}
                    defaultValue={rule?.cap ? decimal(rule.cap) : ''}
                  />
                </label>
                <label className="flex items-center gap-2">
                  <input name="enabled" type="checkbox" defaultChecked={rule?.enabled ?? true} />
                  {t.enabled}
                </label>
              </>
            )}
            <button type="submit" className="acct-btn-primary self-end">
              {busy ? t.busy : t.save}
            </button>
          </fieldset>
        </form>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <span role="status">{isFetching ? t.loading : isError ? aa.domActionFailErr : error}</span>
        <button
          type="button"
          className="acct-btn-secondary"
          disabled={busy || isFetching}
          onClick={() => {
            setError('');
            void refetch();
          }}
        >
          {t.retry}
        </button>
      </div>
    </details>
  );
}
