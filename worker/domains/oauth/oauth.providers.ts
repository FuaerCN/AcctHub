import type { OAuthProvider } from '@shared/contracts/oauth.contract';
import { Errors } from '../../infra/errors';
import { isRedirectStatus } from '../../infra/http';

const OAUTH_FETCH_TIMEOUT_MS = 10_000;

/** 校验第三方头像 URL 仅允许标准 http(s) 协议，阻断 javascript:/data: 等危险协议落库 */
export function sanitizeOAuthAvatarUrl(raw?: string): string {
  const cleaned = (raw || '').replace(/[\p{Cc}]/gu, '').trim();
  if (!cleaned) return '';
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    return parsed.toString().slice(0, 300);
  } catch {
    return '';
  }
}

async function fetchOAuthJson(
  url: string,
  init?: RequestInit
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const res = await fetch(url, {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(OAUTH_FETCH_TIMEOUT_MS),
  });
  if (isRedirectStatus(res.status)) {
    void res.body?.cancel();
    throw Errors.unauthorized('第三方授权服务返回异常重定向，已安全拦截');
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

export interface OAuthProviderCredentials {
  provider: OAuthProvider;
  enabled: boolean;
  clientId: string;
  clientSecret: string;
}

export interface OAuthProfile {
  provider: OAuthProvider;
  providerUserId: string;
  unionId: string;
  email: string;
  emailVerified: boolean;
  nickname: string;
  avatarUrl: string;
}

/** 生成 PKCE S256 code_challenge */
export async function computePkceChallenge(verifier: string): Promise<string> {
  const bytes = new TextEncoder().encode(verifier);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let binary = '';
  for (const b of digest) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** 构造各第三方平台 OAuth 授权跳转地址 */
export async function buildOAuthAuthorizeUrl(params: {
  creds: OAuthProviderCredentials;
  redirectUri: string;
  state: string;
  codeVerifier: string;
}): Promise<string> {
  const { creds, redirectUri, state, codeVerifier } = params;
  if (creds.provider === 'google') {
    const challenge = await computePkceChallenge(codeVerifier);
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.searchParams.set('client_id', creds.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('prompt', 'select_account');
    return url.toString();
  }

  if (creds.provider === 'github') {
    const url = new URL('https://github.com/login/oauth/authorize');
    url.searchParams.set('client_id', creds.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', 'read:user user:email');
    url.searchParams.set('state', state);
    return url.toString();
  }

  if (creds.provider === 'qq') {
    const url = new URL('https://graph.qq.com/oauth2.0/authorize');
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', creds.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('scope', 'get_user_info');
    return url.toString();
  }

  if (creds.provider === 'wechat_open') {
    const url = new URL('https://open.weixin.qq.com/connect/qrconnect');
    url.searchParams.set('appid', creds.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'snsapi_login');
    url.searchParams.set('state', state);
    return `${url.toString()}#wechat_redirect`;
  }

  // 微信公众号网页授权（微信内置浏览器）
  const url = new URL('https://open.weixin.qq.com/connect/oauth2/authorize');
  url.searchParams.set('appid', creds.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'snsapi_userinfo');
  url.searchParams.set('state', state);
  return `${url.toString()}#wechat_redirect`;
}

/** 使用授权 code 向对应 OAuth 平台换取 Access Token 并拉取标准用户画像 */
export async function fetchOAuthUserProfile(params: {
  creds: OAuthProviderCredentials;
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<OAuthProfile> {
  const { creds, code, redirectUri, codeVerifier } = params;

  if (creds.provider === 'google') {
    const tokenRes = await fetchOAuthJson('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier,
      }),
    });
    const tokenData = tokenRes.data as { access_token?: string };
    if (!tokenRes.ok || !tokenData.access_token) throw Errors.unauthorized('Google 授权令牌交换失败');

    const userRes = await fetchOAuthJson('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const u = userRes.data as {
      sub?: string;
      email?: string;
      email_verified?: boolean;
      name?: string;
      picture?: string;
    };
    const providerUserId = String(u.sub || '').trim();
    if (!userRes.ok || !providerUserId) throw Errors.unauthorized('获取 Google 用户信息失败');
    return {
      provider: 'google',
      providerUserId,
      unionId: '',
      email: (u.email || '').trim().toLowerCase(),
      emailVerified: Boolean(u.email_verified),
      nickname: (u.name || u.email?.split('@')[0] || 'Google User').slice(0, 32),
      avatarUrl: sanitizeOAuthAvatarUrl(u.picture),
    };
  }

  if (creds.provider === 'github') {
    const tokenRes = await fetchOAuthJson('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    const tokenData = tokenRes.data as { access_token?: string };
    if (!tokenRes.ok || !tokenData.access_token) throw Errors.unauthorized('GitHub 授权令牌交换失败');

    const ghHeaders = {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'AcctHub-OAuth',
    };
    const [uRes, eRes] = await Promise.all([
      fetchOAuthJson('https://api.github.com/user', { headers: ghHeaders }),
      fetchOAuthJson('https://api.github.com/user/emails', { headers: ghHeaders }),
    ]);
    const u = uRes.data as {
      id?: number;
      login?: string;
      name?: string;
      email?: string;
      avatar_url?: string;
    };
    const providerUserId = String(u.id ?? '').trim();
    if (!uRes.ok || !providerUserId) throw Errors.unauthorized('获取 GitHub 用户信息失败');
    const emails =
      eRes.ok && Array.isArray(eRes.data)
        ? (eRes.data as Array<{ email?: string; primary?: boolean; verified?: boolean }>)
        : [];
    const hasVerifiedEmail = (e: { email?: string; verified?: boolean }) =>
      e.verified === true && Boolean(e.email?.trim());
    const primaryVerified =
      emails.find((e) => e.primary && hasVerifiedEmail(e)) || emails.find(hasVerifiedEmail);
    const verifiedEmail = (primaryVerified?.email || '').trim().toLowerCase();
    const email = verifiedEmail || (u.email || '').trim().toLowerCase();
    return {
      provider: 'github',
      providerUserId,
      unionId: '',
      email,
      emailVerified: Boolean(verifiedEmail),
      nickname: (u.name || u.login || 'GitHub User').slice(0, 32),
      avatarUrl: sanitizeOAuthAvatarUrl(u.avatar_url),
    };
  }

  if (creds.provider === 'qq') {
    const tokenUrl = new URL('https://graph.qq.com/oauth2.0/token');
    tokenUrl.searchParams.set('grant_type', 'authorization_code');
    tokenUrl.searchParams.set('client_id', creds.clientId);
    tokenUrl.searchParams.set('client_secret', creds.clientSecret);
    tokenUrl.searchParams.set('code', code);
    tokenUrl.searchParams.set('redirect_uri', redirectUri);
    tokenUrl.searchParams.set('fmt', 'json');
    const tokenRes = await fetchOAuthJson(tokenUrl.toString());
    const tokenData = tokenRes.data as { access_token?: string };
    if (!tokenRes.ok || !tokenData.access_token) throw Errors.unauthorized('QQ 互联授权令牌交换失败');

    const meRes = await fetchOAuthJson(
      `https://graph.qq.com/oauth2.0/me?access_token=${encodeURIComponent(tokenData.access_token)}&unionid=1&fmt=json`
    );
    const me = meRes.data as { openid?: string; unionid?: string };
    const openid = String(me.openid || '').trim();
    if (!meRes.ok || !openid) throw Errors.unauthorized('获取 QQ OpenID 失败');

    const infoUrl = new URL('https://graph.qq.com/user/get_user_info');
    infoUrl.searchParams.set('access_token', tokenData.access_token);
    infoUrl.searchParams.set('oauth_consumer_key', creds.clientId);
    infoUrl.searchParams.set('openid', openid);
    const infoRes = await fetchOAuthJson(infoUrl.toString());
    const info = infoRes.data as {
      nickname?: string;
      figureurl_qq_2?: string;
      figureurl_qq_1?: string;
    };
    return {
      provider: 'qq',
      providerUserId: openid,
      unionId: String(me.unionid || '').trim(),
      email: '',
      emailVerified: false,
      nickname: (info.nickname || `QQ_${openid.slice(-6)}`).slice(0, 32),
      avatarUrl: sanitizeOAuthAvatarUrl(info.figureurl_qq_2 || info.figureurl_qq_1),
    };
  }

  // 微信开放平台 (wechat_open) 与 微信公众号网页授权 (wechat_mp) 共用标准 sns 接口
  const tokenUrl = new URL('https://api.weixin.qq.com/sns/oauth2/access_token');
  tokenUrl.searchParams.set('appid', creds.clientId);
  tokenUrl.searchParams.set('secret', creds.clientSecret);
  tokenUrl.searchParams.set('code', code);
  tokenUrl.searchParams.set('grant_type', 'authorization_code');
  const tokenRes = await fetchOAuthJson(tokenUrl.toString());
  const tokenData = tokenRes.data as {
    access_token?: string;
    openid?: string;
    unionid?: string;
  };
  const tokenOpenId = String(tokenData.openid || '').trim();
  if (!tokenRes.ok || !tokenData.access_token || !tokenOpenId) {
    throw Errors.unauthorized('微信授权令牌交换失败');
  }

  const infoUrl = new URL('https://api.weixin.qq.com/sns/userinfo');
  infoUrl.searchParams.set('access_token', tokenData.access_token);
  infoUrl.searchParams.set('openid', tokenOpenId);
  infoUrl.searchParams.set('lang', 'zh_CN');
  const infoRes = await fetchOAuthJson(infoUrl.toString());
  const info = infoRes.data as {
    openid?: string;
    unionid?: string;
    nickname?: string;
    headimgurl?: string;
  };
  const infoOpenId = String(info.openid || '').trim();
  if (infoOpenId && infoOpenId !== tokenOpenId) {
    throw Errors.unauthorized('微信用户身份回执与授权令牌不一致，已安全拦截');
  }
  const tokenUnionId = String(tokenData.unionid || '').trim();
  const infoUnionId = String(info.unionid || '').trim();
  if (tokenUnionId && infoUnionId && infoUnionId !== tokenUnionId) {
    throw Errors.unauthorized('微信 UnionID 回执与授权令牌不一致，已安全拦截');
  }
  return {
    provider: creds.provider,
    providerUserId: tokenOpenId,
    unionId: tokenUnionId || infoUnionId,
    email: '',
    emailVerified: false,
    nickname: (info.nickname || `WX_${tokenOpenId.slice(-6)}`).slice(0, 32),
    avatarUrl: sanitizeOAuthAvatarUrl(info.headimgurl),
  };
}
