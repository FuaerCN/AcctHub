import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { issueSession, type SignedIn } from '../identity/index.ts';
import { authorize, endOthers, lockSession } from '../identity/security.ts';

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
type Flow = {
  slug: string;
  issuer: string;
  client_id: string;
  session_id: string | null;
  state: string;
  nonce: string;
  verifier: string;
};
export function provider(url: string) {
  const providers = z
    .array(
      z.strictObject({ origin: z.url(), issuer: z.url(), id: z.string().min(1), secret: z.string().min(1) })
    )
    .parse(JSON.parse(process.env.OIDC_PROVIDERS || '[]'));
  const matches = providers.filter((p) => new URL(p.origin).host === new URL(url).host);
  if (matches.length !== 1) return null;
  const { origin, issuer, id, secret } = matches[0];
  if (!origin.startsWith('https://') || new URL(origin).origin !== origin || !issuer.startsWith('https://'))
    return null;
  const config = () =>
    oidc.discovery(new URL(issuer), id, secret, undefined, {
      execute: [oidc.enableNonRepudiationChecks],
      timeout: 8,
    });
  return {
    issuer,
    id,
    origin,
    async redirect(state: string, nonce: string, verifier: string) {
      return oidc.buildAuthorizationUrl(await config(), {
        redirect_uri: `${origin}/api/oidc/callback`,
        scope: 'openid',
        state,
        nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
      }).href;
    },
    async verify(callback: URL, flow: Flow) {
      const canonical = new URL(`${origin}/api/oidc/callback`);
      canonical.search = callback.search;
      const result = await oidc.authorizationCodeGrant(await config(), canonical, {
        expectedNonce: flow.nonce,
        expectedState: flow.state,
        pkceCodeVerifier: flow.verifier,
        idTokenExpected: true,
      });
      const claims = result.claims();
      return claims?.iss === issuer ? claims.sub : null;
    },
  };
}
type Provider = NonNullable<ReturnType<typeof provider>>;
export async function begin(db: Db, p: Provider, slug: string, user?: SignedIn) {
  const cookie = oidc.randomState(),
    state = oidc.randomState(),
    nonce = oidc.randomNonce(),
    verifier = oidc.randomPKCECodeVerifier();
  const redirect = await p.redirect(state, nonce, verifier);
  const rows = await db.execute(sql`
 WITH expired AS (DELETE FROM oidc_flows WHERE expires_at<=now())
 INSERT INTO oidc_flows(digest,slug,issuer,client_id,session_id,state,nonce,verifier)
 SELECT ${digest(cookie)},slug,${p.issuer},${p.id},${user?.session_id ?? null},${state},${nonce},${verifier}
 FROM tenants WHERE slug=${slug} RETURNING state`);
  return rows.length ? { cookie, redirect } : null;
}

export async function callback(db: Db, p: Provider, cookie: string, url: URL, bound: string | null) {
  // 在请求令牌端点前原子消费授权流程，网络异常时必须重新开始。
  const [flow] =
    await db.execute<Flow>(sql`DELETE FROM oidc_flows WHERE digest=${digest(cookie)} AND expires_at>now()
  AND state=${url.searchParams.get('state')} AND verifier IS NOT NULL AND issuer=${p.issuer} AND client_id=${p.id} RETURNING *`);
  if (!flow || (bound && flow.slug !== bound)) return null;
  const subject = await p.verify(url, flow);
  if (!subject || subject.length > 255) return null;
  if (flow.session_id) {
    const session_id = flow.session_id;
    return db.transaction(async (tx) => {
      const [owner] = await tx.execute<{ tenant: string; buyer: string }>(sql`
        SELECT tenant,buyer FROM sessions JOIN tenants USING(tenant)
        WHERE id=${session_id} AND slug=${flow.slug}`);
      if (!owner || !(await lockSession(tx, { ...owner, session_id }))) return null;
      const rows = await tx.execute(sql`INSERT INTO oidc_links(tenant,buyer,issuer,subject)
        VALUES(${owner.tenant},${owner.buyer},${p.issuer},${subject}) ON CONFLICT DO NOTHING RETURNING buyer`);
      return rows.length ? { slug: flow.slug, mode: 'linked' } : null;
    });
  }
  // 登录令牌不经跳转地址。只有原浏览器可在两分钟内完成 MFA 与登录。
  const ticket = oidc.randomState();
  await db.execute(sql`INSERT INTO oidc_flows(digest,slug,issuer,client_id,state,nonce,subject,expires_at)
 VALUES(${digest(ticket)},${flow.slug},${p.issuer},${p.id},${flow.state},${flow.nonce},${subject},clock_timestamp()+interval '2 minutes')`);
  return { slug: flow.slug, mode: 'continue', ticket };
}

export async function complete(db: Db, p: Provider, ticket: string, bound: string | null, code?: string) {
  return db.transaction(async (tx) => {
    const [user] = await tx.execute<{ tenant: string; buyer: string; slug: string }>(sql`
   SELECT t.tenant,a.buyer,t.slug FROM oidc_flows f JOIN tenants t USING(slug)
   JOIN oidc_links l ON l.tenant=t.tenant AND l.issuer=f.issuer AND l.subject=f.subject
   JOIN accounts a ON a.tenant=l.tenant AND a.buyer=l.buyer
   WHERE not a.suspended AND f.digest=${digest(ticket)} AND f.expires_at>now() AND f.issuer=${p.issuer} AND f.client_id=${p.id}
   FOR UPDATE OF f,a`);
    if (!user || (bound && bound !== user.slug)) return null;
    // 与解绑保持账号在前、绑定记录在后的锁顺序，等待期间可能已解绑或超时。
    const link = await tx.execute(sql`SELECT 1 FROM oidc_links l JOIN oidc_flows f
      ON l.issuer=f.issuer AND l.subject=f.subject
      WHERE f.digest=${digest(ticket)} AND f.expires_at>clock_timestamp()
      AND l.tenant=${user.tenant} AND l.buyer=${user.buyer} FOR UPDATE OF l`);
    if (!link.length) return null;
    const factor = await authorize(tx, user, code);
    if (factor === 'required') return { factorRequired: true };
    if (factor === 'invalid') return null;
    await tx.execute(sql`DELETE FROM oidc_flows WHERE digest=${digest(ticket)}`);
    return { token: await issueSession(tx, user.tenant, user.buyer) };
  });
}
export async function linked(db: Db, user: SignedIn) {
  const rows = await db.execute(
    sql`SELECT 1 FROM oidc_links WHERE tenant=${user.tenant} AND buyer=${user.buyer}`
  );
  return !!rows.length;
}
export async function unlink(db: Db, user: SignedIn) {
  return db.transaction(async (tx) => {
    if (!(await lockSession(tx, user))) return false;
    const rows = await tx.execute(
      sql`DELETE FROM oidc_links WHERE tenant=${user.tenant} AND buyer=${user.buyer} RETURNING buyer`
    );
    if (!rows.length) return false;
    await endOthers(tx, user);
    return true;
  });
}
