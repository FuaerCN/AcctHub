import { useMutation, useQuery } from '@tanstack/react-query';
import { branchSession, currentBranch } from '../api/branch';
import { getGuestPolicy, updateGuestPolicy } from '../api/guest-policy';
import { session } from '../api/orders.api';
import { usePrivateSessionScope } from '../app/PrivateSession';
import { invalidateOuterStorefrontQueries } from '../app/query-client';
import { useAdminProductEditorI18n } from '../i18n/namespaces/admin-product-editor';

export function GuestPolicyCard({ branch = false }: { branch?: boolean }) {
  const t = useAdminProductEditorI18n();
  const scope = usePrivateSessionScope();
  const active = branch ? currentBranch()?.id : 'main';
  const token = branch ? branchSession : session;
  const query = useQuery({
    queryKey: ['guest-policy', scope, active],
    enabled: active !== undefined,
    queryFn: ({ signal }) => getGuestPolicy(token(), signal),
    retry: false,
  });
  const update = useMutation({
    mutationFn: (input: Parameters<typeof updateGuestPolicy>[1]) => updateGuestPolicy(token(), input),
    onSuccess: () => invalidateOuterStorefrontQueries({ bootstrap: true, catalog: true }),
    onSettled: async () => {
      await query.refetch();
    },
  });
  const data = query.data;
  if (active === undefined) return null;
  return (
    <section className="paper-card rounded-2xl p-6 space-y-3">
      <h3 className="font-editorial text-lg font-semibold">{t.peGuestPolicy}</h3>
      <p className="text-xs leading-relaxed" style={{ color: 'var(--ink-secondary)' }}>
        {data?.restricted ? t.peGuestRestricted : t.peGuestDescription}
      </p>
      {query.isError ? (
        <button
          type="button"
          className="text-xs underline cursor-pointer"
          onClick={() => void query.refetch()}
        >
          {t.peGuestRetry}
        </button>
      ) : data ? (
        <div className="flex flex-wrap gap-x-6 gap-y-3">
          {(['enabled', 'allowBranches'] as const).map((key) => (
            <label key={key} className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
              <input
                type="checkbox"
                checked={data[key] && !data.restricted}
                disabled={data.restricted || query.isFetching || update.isPending}
                onChange={(e) =>
                  update.mutate({
                    version: data.version,
                    enabled: data.enabled,
                    allowBranches: data.allowBranches,
                    [key]: e.currentTarget.checked,
                  })
                }
              />
              {key === 'enabled' ? t.peGuestDefault : t.peGuestBranches}
            </label>
          ))}
        </div>
      ) : null}
      {update.isError && (
        <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
          {t.peGuestError}
        </p>
      )}
      {update.isSuccess && !query.isError && (
        <p role="status" className="text-xs" style={{ color: 'var(--success)' }}>
          {t.peGuestSaved}
        </p>
      )}
    </section>
  );
}
