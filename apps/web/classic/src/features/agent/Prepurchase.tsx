import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { currentBranch } from '../../api/branch';
import { getAuthScope } from '../../api/http';
import {
  type Procurement,
  pendingStock,
  policy,
  prepurchases,
  purchaseStock,
  rememberStock,
} from '../../api/prepurchase';
import { openConfirm } from '../../components/ConfirmDialog';
import { usePrepurchaseText } from '../../i18n/prepurchase';
import { toast } from '../../lib/toast';

const money = (price: string, qty = 1) => {
  const cents = BigInt(price) * BigInt(qty);
  return `¥${cents / 100n}.${String(cents % 100n).padStart(2, '0')}`;
};

export function PrepurchasePolicy() {
  return <Prepurchase owner />;
}

export function Prepurchase({
  owner = false,
  onRefreshUser,
}: {
  owner?: boolean;
  onRefreshUser?: () => void;
}) {
  const t = usePrepurchaseText();
  const [open, setOpen] = useState(false);
  const scope = getAuthScope();
  const branch = owner ? '' : currentBranch()?.branch;
  return (
    <details
      data-prepurchase={owner ? 'policy' : 'order'}
      className={owner ? 'p-5 text-xs' : 'text-xs'}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-bold">{owner ? t.policy : t.title}</summary>
      {open && (
        <Panel
          key={`${scope}/${branch}`}
          scope={scope}
          branch={branch}
          owner={owner}
          onRefreshUser={onRefreshUser}
        />
      )}
    </details>
  );
}

function Panel({
  owner,
  scope,
  branch,
  onRefreshUser,
}: {
  owner: boolean;
  scope: string;
  branch?: string;
  onRefreshUser?: () => void;
}) {
  const t = usePrepurchaseText();
  const { data, isLoading, isError, refetch, isFetching } = useQuery({
    queryKey: ['prepurchase', scope, owner, branch],
    queryFn: prepurchases,
    retry: false,
  });
  const [selected, setSelected] = useState('');
  const [target, setTarget] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [unknown, setUnknown] = useState<Procurement | undefined>(() => pendingStock(branch));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const source = data?.sources.find((s) => s.sku === selected);
  const targets = data?.targets.filter((o) => o.branch === branch && o.cents === source?.cents) ?? [];
  const item = targets.find((o) => o.sku === target);
  const qty = Number(quantity);
  const valid = source && item && Number.isInteger(qty) && qty >= 1 && qty <= source.units;
  const act = async (order?: Procurement) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      if (owner && source) {
        await policy(source.sku, !source.enabled);
      } else if (order) {
        if (
          !unknown &&
          !(await openConfirm({
            title: t.title,
            description: `${source?.title} → ${item?.slug} / ${item?.title} × ${order.quantity} · ${money(order.cents, order.quantity)}`,
            detail: t.hint,
            confirmLabel: t.confirm,
            tone: 'accent',
          }))
        )
          return;
        if (getAuthScope() !== scope || currentBranch()?.branch !== order.branch) return;
        rememberStock(order);
        const { id } = await purchaseStock(order);
        rememberStock(order, true);
        setUnknown(undefined);
        toast.auto(`${t.success} · ${id}`);
        onRefreshUser?.();
      } else return;
      await refetch();
    } catch (e) {
      if (order && e instanceof Error && ['INTERNAL', 'UNAVAILABLE'].includes(e.message)) {
        setUnknown(order);
      } else {
        if (order) rememberStock(order, true);
        setUnknown(undefined);
        setError(e instanceof Error && e.message === 'INSUFFICIENT' ? t.denied : t.failed);
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 grid min-w-0 gap-3 sm:grid-cols-2">
      <div className="flex flex-wrap items-center justify-between gap-2 sm:col-span-2">
        <span role="status">
          {isLoading ? t.loading : isError ? t.failed : !data?.sources.length ? t.empty : owner ? '' : t.hint}
        </span>
        <button
          className="acct-btn-secondary"
          type="button"
          onClick={() => void refetch()}
          disabled={busy || isFetching}
        >
          {t.refresh}
        </button>
      </div>
      {!!data?.sources.length && (
        <>
          <label className="min-w-0">
            {t.source}
            <select
              className="acct-input mt-1 w-full"
              value={selected}
              disabled={busy || !!unknown}
              onChange={(e) => {
                setSelected(e.target.value);
                setTarget('');
                setQuantity('1');
                setError('');
              }}
            >
              <option value="">—</option>
              {data.sources.map((s) => (
                <option key={s.sku} value={s.sku}>
                  {s.title} · {s.sku.slice(0, 8)} ·{' '}
                  {owner ? (s.enabled ? t.enabled : t.disabled) : `${money(s.cents)} · ${t.stock} ${s.units}`}
                </option>
              ))}
            </select>
          </label>
          {owner ? (
            <button
              type="button"
              className="acct-btn-primary self-end"
              disabled={busy || !source}
              onClick={() => void act()}
            >
              {busy ? t.wait : source?.enabled ? t.disabled : t.enabled}
            </button>
          ) : (
            <>
              <label className="min-w-0">
                {t.target}
                <select
                  className="acct-input mt-1 w-full"
                  value={target}
                  disabled={!source || busy || !!unknown}
                  onChange={(e) => setTarget(e.target.value)}
                >
                  <option value="">—</option>
                  {targets.map((o) => (
                    <option key={o.sku} value={o.sku}>
                      {o.slug} · {o.title} · {o.sku.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
              {source && !targets.length && <p className="sm:col-span-2">{t.noTarget}</p>}
              <label>
                {t.qty}
                <input
                  className="acct-input mt-1 w-full"
                  type="number"
                  min={1}
                  max={source?.units ?? 500}
                  step={1}
                  value={quantity}
                  disabled={busy || !!unknown}
                  onChange={(e) => setQuantity(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="acct-btn-primary self-end"
                disabled={busy || !valid || !!unknown}
                onClick={() => {
                  if (valid && source && item)
                    void act({
                      requestId: crypto.randomUUID(),
                      source: source.sku,
                      sku: item.sku,
                      branch: item.branch,
                      quantity: qty,
                      cents: source.cents,
                    });
                }}
              >
                {busy ? t.wait : valid && source ? `${t.confirm} · ${money(source.cents, qty)}` : t.confirm}
              </button>
            </>
          )}
        </>
      )}
      {unknown && (
        <button
          className="acct-btn-secondary sm:col-span-2"
          type="button"
          disabled={busy}
          onClick={() => void act(unknown)}
        >
          {t.unknown} · {t.retry}
        </button>
      )}
      {error && (
        <p role="alert" className="sm:col-span-2" style={{ color: 'var(--danger)' }}>
          {error}
        </p>
      )}
      {!owner && !!data?.receipts.some((r) => r.branch === branch) && (
        <div className="space-y-2 sm:col-span-2">
          <h4 className="font-bold">{t.recent}</h4>
          {data.receipts
            .filter((r) => r.branch === branch)
            .map((r) => (
              <p key={r.id} className="break-all">
                {data.targets.find((o) => o.branch === branch && o.sku === r.sku)?.title ?? r.sku} ×{' '}
                {r.quantity} · {money(r.cents, r.quantity)} · {r.id}
              </p>
            ))}
        </div>
      )}
    </div>
  );
}
