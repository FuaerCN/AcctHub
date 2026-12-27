import { useMutation, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import type { Person } from './auth';
import { Notice, type Props, post } from './fields';
import { referralText } from './referralText';
import { api, issue } from './shop';
export function Referral({ t, session, lang, user }: Props & { lang: string; user: Person }) {
  const w = referralText(lang);
  const query = useQuery({
    queryKey: ['referrals', user.slug, user.email],
    queryFn: ({ signal }) =>
      api(z.object({ invite: z.uuid(), bps: z.number(), count: z.number() }), session, '/referrals', {
        signal,
      }),
  });
  const save = useMutation({
    mutationFn: (bps: number) => api(z.object({ ok: z.literal(true) }), session, '/referrals', post({ bps })),
    onSuccess: async () => {
      await query.refetch();
    },
  });
  const copy = useMutation({ mutationFn: async (url: string) => navigator.clipboard.writeText(url) });
  if (query.error) return <p role="alert">{t[issue(query.error)]}</p>;
  if (!query.data) return <p>{t.busy}</p>;
  const { invite, count, bps } = query.data;
  const url = new URL('/', location.origin);
  url.searchParams.set('shop', user.slug);
  url.searchParams.set('invite', invite);
  return (
    <section>
      <h2>{w.title}</h2>
      <p>
        {w.count} · {count}
      </p>
      <div className="inline">
        <input readOnly value={url.href} aria-label={w.title} onFocus={(e) => e.currentTarget.select()} />
        <button type="button" onClick={() => copy.mutate(url.href)}>
          {copy.isSuccess ? t.copied : t.copyCode}
        </button>
      </div>
      {copy.error && <p role="alert">{t.retry}</p>}
      {user.role === 'admin' ? (
        <>
          <p>{w.hint}</p>
          <form
            key={bps}
            className="inline"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate(Number(new FormData(e.currentTarget).get('bps')));
            }}
          >
            <label>
              {t.bps}
              <input name="bps" type="number" min={0} max={10000} required defaultValue={bps} />
            </label>
            <button type="submit" disabled={save.isPending}>
              {t.save}
            </button>
          </form>
          <Notice result={save} t={t} />
        </>
      ) : (
        <p>{user.role === 'agent' && bps > 0 ? `${t.bps} · ${bps / 100}%` : w.none}</p>
      )}
    </section>
  );
}
