import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { generate } from 'otplib';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installOidc } from '../../apps/api/oidc.ts';
import { configureFactor, createTenant, issueSession, session } from '../identity/index.ts';
import { confirm } from '../identity/security.ts';
import type { Actor } from '../store/index.ts';
import { changeProvider, configuration, permitted } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installOidc(app, db);
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await client.end();
});
it('本地模拟 OIDC 签发方，实际执行发现、签名校验、绑定、两步验证登录和解绑', async () => {
  const issuer = 'https://id.invalid',
    origin = 'https://store.invalid',
    id = randomUUID(),
    slug = randomUUID(),
    password = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'tester@ex.org', password);
  const token = await issueSession(db, tenant, buyer);
  const auth = await session(db, token);
  if (!auth) throw new Error('缺少测试账号');
  vi.stubEnv(
    'OIDC_PROVIDERS',
    JSON.stringify([
      { origin, issuer, id, secret: randomUUID() },
      { origin: 'https://other.invalid', issuer: 'https://id2.invalid', id: 'other', secret: randomUUID() },
    ])
  );
  expect(await configuration(db, tenant, origin)).toEqual({
    origin,
    issuer,
    client_id: id,
    enabled: true,
    version: 0,
  });
  expect(await changeProvider(db, { tenant, buyer }, origin, 0, false)).toMatchObject({
    version: 1,
    enabled: false,
  });
  expect(await permitted(db, origin, slug)).toBe(false);
  expect(await changeProvider(db, { tenant, buyer }, origin, 0, true)).toBeNull();
  expect(await changeProvider(db, { tenant, buyer }, origin, 1, true)).toMatchObject({
    version: 2,
    enabled: true,
  });
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  let nonce = '';
  vi.stubGlobal('fetch', async (target: URL | string) => {
    switch (String(target)) {
      case `${issuer}/.well-known/openid-configuration`:
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
          response_types_supported: ['code'],
          id_token_signing_alg_values_supported: ['RS256'],
          subject_types_supported: ['public'],
        });
      case `${issuer}/keys`:
        return Response.json({ keys: [{ ...jwk, kid: 'test-key', alg: 'RS256' }] });
      case `${issuer}/token`: {
        const signed = await new SignJWT({ nonce })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
          .setSubject('local-test')
          .setIssuer(issuer)
          .setIssuedAt()
          .setAudience(id)
          .setExpirationTime('2m')
          .sign(privateKey);
        return Response.json({ id_token: signed, access_token: randomUUID(), token_type: 'Bearer' });
      }
      default:
        throw new Error('仅允许模拟请求');
    }
  });
  function request(path: string, body?: unknown, auth = '', cookie = '', method = body ? 'POST' : 'GET') {
    return app.request(`http://store.invalid/api/oidc/${path}`, {
      method,
      headers: {
        Origin: origin,
        Authorization: `Bearer ${auth}`,
        Cookie: cookie,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  const cookie = (r: Response) => r.headers.get('Set-Cookie')?.split(';')[0] ?? '';
  async function redirect(mode: string) {
    const res = await request('start', { mode, slug }, mode === 'link' ? token : '');
    const parsed = z.object({ redirect: z.url() }).parse(await res.json());
    const params = new URL(parsed.redirect).searchParams;
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('redirect_uri')).toBe(`${origin}/api/oidc/callback`);
    nonce = params.get('nonce') ?? '';
    return request(`callback?state=${params.get('state')}&code=local`, undefined, '', cookie(res));
  }
  expect((await redirect('link')).headers.get('Location')).toContain('oidc=linked');
  const setup = await configureFactor(db, auth, password);
  if (!setup || !('uri' in setup)) throw new Error('无法绑定验证器');
  const secret = new URL(setup.uri).searchParams.get('secret');
  if (!secret) throw new Error('缺少本地验证码');
  vi.useFakeTimers({ toFake: ['Date'] });
  const confirmed = await confirm(db, auth, await generate({ secret }));
  if (!confirmed) throw new Error('绑定未生效');
  const result = await redirect('login');
  expect(result.headers.get('Location')).toContain('oidc=continue');
  const ticket = cookie(result);
  expect(await (await request('complete', {}, '', ticket)).json()).toEqual({ factorRequired: true });
  const signed = z
    .object({ token: z.string() })
    .parse(await (await request('complete', { code: confirmed.codes[0] }, '', ticket)).json());
  expect((await session(db, signed.token))?.buyer).toBe(buyer);
  expect((await request('link', undefined, token, '', 'DELETE')).status).toBe(200);
  expect(await session(db, signed.token)).toBeUndefined();
  expect(await (await request('status', undefined, token)).json()).toMatchObject({ linked: false });
});
