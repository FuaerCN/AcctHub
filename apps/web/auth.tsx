import { useMutation, useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { duty } from '../../packages/contracts/staff.ts';
import { AuthDialog } from './AuthDialog';
import { Notice, type Props, post, type Text } from './fields';
import { Guest } from './Guest';
import { Mail } from './Mail';
import { Oidc } from './Oidc';
import { PublicShop, targetStore } from './PublicShop';
import { referralText } from './referralText';
import { Code, Security, useSecurity } from './Security';
import { api } from './shop';

const person = z.object({
  duty: duty.optional(),
  guest: z.boolean().optional(),
  email: z.string(),
  slug: z.string(),
  role: z.enum(['admin', 'agent', 'member']),
});
export type Person = z.infer<typeof person>;
export const ok = z.object({ ok: z.literal(true) });

export function usePerson(session: string) {
  return useQuery({
    queryKey: ['me'],
    enabled: Boolean(session),
    queryFn: ({ signal }) => api(person, session, '/auth/me', { signal }),
  });
}

export function Access({
  t,
  enter,
  changed,
  lang = 'zh-CN',
}: {
  t: Text;
  enter: (token: string) => void;
  changed: boolean;
  lang?: string;
}) {
  const [chosen, setSlug] = useState(
    () => new URLSearchParams(location.search).get('shop')?.toLowerCase() ?? 'main'
  );
  const host = useQuery({
    queryKey: ['host'],
    queryFn: ({ signal }) => api(z.object({ slug: z.string().nullable() }), '', '/site', { signal }),
  });
  const slug = host.data?.slug ?? chosen;
  const [selection, select] = useState<{ slug: string; sku: string; title: string }>();
  const item = selection?.slug === slug ? selection : undefined;
  function proceed(token: string, recover = false) {
    if (recover || item) targetStore(slug, recover ? undefined : item?.sku);
    enter(token);
  }
  const [invite, setInvite] = useState(() => new URLSearchParams(location.search).get('invite'));
  const [mode, setMode] = useState<'login' | 'register'>(invite ? 'register' : 'login');
  const [challenge, setChallenge] = useState(false);
  const login = useMutation({
    gcTime: 0,
    mutationFn: (form: FormData) =>
      api(
        z.union([person.extend({ token: z.string().min(1) }), z.object({ factorRequired: z.literal(true) })]),
        '',
        `/auth/${mode}`,
        post(Object.fromEntries(form))
      ),
    onSuccess: (data) => {
      if ('token' in data) {
        const url = new URL(location.href);
        url.searchParams.delete('invite');
        history.replaceState(history.state, '', url);
        proceed(data.token);
      } else setChallenge(true);
    },
  });
  return (
    <main className="login">
      <section className="entry-catalog">
        {host.data && (
          <PublicShop
            key={slug}
            slug={slug}
            t={t}
            select={({ sku, title }) => {
              select({ slug, sku, title });
              document.querySelector<HTMLDialogElement>('#access')?.showModal();
              document.getElementById('access-email')?.focus();
            }}
          />
        )}
      </section>
      <AuthDialog
        lang={lang}
        busy={login.isPending}
        show={!!invite || changed}
        register={mode === 'register'}
      >
        <form
          className="auth-fields"
          onSubmit={(e) => {
            e.preventDefault();
            login.mutate(new FormData(e.currentTarget));
          }}
        >
          <h1 className="sr-only">{t.market}</h1>
          {item && (
            <div role="status" style={{ overflowWrap: 'anywhere' }}>
              {t.buy} · {item.title} · {item.sku}
              <button className="plain" type="button" onClick={() => select(undefined)}>
                {t.cancel}
              </button>
            </div>
          )}
          <div className="switch">
            {(['login', 'register'] as const).map((key) => (
              <button
                type="button"
                key={key}
                id={`${key}-mode`}
                aria-pressed={mode === key}
                disabled={login.isPending}
                onClick={() => {
                  login.reset();
                  setChallenge(false);
                  setMode(key);
                }}
              >
                {t[key]}
              </button>
            ))}
          </div>
          {changed && <p role="status">{t.changed}</p>}
          {mode === 'register' && invite && (
            <p>
              <input type="hidden" name="invite" value={invite} />
              {referralText(lang).invited}
              <button type="button" disabled={login.isPending} onClick={() => setInvite(null)}>
                {referralText(lang).remove}
              </button>
            </p>
          )}
          <label>
            {t.slug}
            <input
              required
              name="slug"
              value={slug}
              readOnly={Boolean(host.data?.slug)}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              maxLength={48}
              autoCapitalize="off"
            />
          </label>
          <label>
            {t.email}
            <input id="access-email" required type="email" name="email" autoComplete="username" />
          </label>
          <label>
            {t.password}
            <input
              type="password"
              name="password"
              required
              minLength={12}
              maxLength={128}
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            />
          </label>
          <small>{t.pwdHint}</small>
          {challenge && <Code lang={lang} />}
          {!login.isSuccess && <Notice t={t} result={login} />}
          {host.error && (
            <button type="button" onClick={() => host.refetch()}>
              {t.retry}
            </button>
          )}
          <button type="submit" id="auth-submit" disabled={login.isPending || !host.data}>
            {t[mode]}
            <ArrowRight size={17} />
          </button>
        </form>
        {host.data && mode === 'login' && <Guest key={slug} slug={slug} lang={lang} t={t} enter={proceed} />}
        {mode === 'login' && host.data && <Mail key={`mail:${slug}`} t={t} slug={slug} lang={lang} />}
        {mode === 'login' && host.data && (
          <Oidc key={`oidc:${slug}`} slug={slug} lang={lang} t={t} enter={proceed} />
        )}
      </AuthDialog>{' '}
    </main>
  );
}
export function Account({
  session,
  t,
  user,
  changed,
  lang = 'zh-CN',
}: { user: Person; changed: () => void; lang?: string } & Props) {
  const security = useSecurity(session);
  const update = useMutation({
    mutationFn: (data: FormData) => api(ok, session, '/auth/password', post(Object.fromEntries(data))),
    onSuccess: changed,
  });
  return (
    <main>
      <h1>{t.account}</h1>
      <article className="narrow">
        <b>{user.email}</b>
        <small>
          {user.slug} · {t[user.role]}
        </small>
        {user.guest ? (
          <Mail t={t} slug={user.slug} lang={lang} upgrade={{ email: user.email, changed }} />
        ) : (
          <form
            id="password-form"
            onSubmit={(e) => {
              e.preventDefault();
              update.mutate(new FormData(e.currentTarget));
            }}
          >
            <label>
              {t.currentPassword}
              <input type="password" name="currentPassword" autoComplete="current-password" required />
            </label>
            <label>
              {t.newPassword}
              <input
                type="password"
                name="newPassword"
                autoComplete="new-password"
                minLength={12}
                maxLength={128}
                required
              />
            </label>
            <small>{t.pwdHint}</small>
            {security.data?.enabled && <Code lang={lang} />}
            <Notice t={t} result={update} />
            <button disabled={update.isPending} type="submit">
              {t.change}
            </button>
          </form>
        )}
      </article>
      <Security guest={user.guest} session={session} t={t} lang={lang} />
      <Oidc session={session} slug={user.slug} t={t} lang={lang} />
    </main>
  );
}
