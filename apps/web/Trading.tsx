import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { ok } from './auth';
import { Notice, type Props, post } from './fields';
import { api, issue } from './shop';

export function Trading({ session, t }: Props) {
  const client = useQueryClient();
  const q = useQuery({
    queryKey: ['trading'],
    queryFn: ({ signal }) =>
      api(
        z.object({ paused: z.boolean(), version: z.number(), reason: z.string().nullable() }),
        session,
        '/manage/trading',
        { signal }
      ),
  });
  const change = useMutation({
    mutationFn: (data: { paused: boolean; version: number; reason: string }) =>
      api(ok, session, '/manage/trading', post(data)),
    onSettled: () => client.invalidateQueries(),
  });
  if (q.error) return <p role="alert">{t[issue(q.error)]}</p>;
  const state = q.data;
  if (!state) return null;
  return (
    <details open={state.paused}>
      <summary>{state.paused ? t.resumeTrading : t.stopTrading}</summary>
      <p>{t.PAUSED}</p>
      {state.reason && (
        <p>
          {t.tradeReason} · {state.reason}
        </p>
      )}
      <form
        key={state.version}
        onSubmit={(e) => {
          e.preventDefault();
          change.mutate({
            paused: !state.paused,
            version: state.version,
            reason: String(new FormData(e.currentTarget).get('reason')),
          });
        }}
      >
        <label>
          {t.tradeReason}
          <input name="reason" required maxLength={240} />
        </label>
        <button type="submit" disabled={change.isPending}>
          {state.paused ? t.resumeTrading : t.stopTrading}
        </button>
      </form>
      <Notice result={change} t={t} />
    </details>
  );
}
