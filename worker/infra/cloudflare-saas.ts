import { inArray } from 'drizzle-orm';
import { siteSettings } from '../db/schema/index';
import type { Env } from '../env';
import { createDb } from './db';
import { Errors } from './errors';
import { isRedirectStatus } from './http';
import { readSiteCredential } from './site-credential';

export interface CloudflareSaasConfig {
  zoneId: string;
  apiToken: string;
  cnameTarget: string;
  neutralBaseDomain: string;
}

export interface CustomHostnameSyncResult {
  mode: 'cloudflare_saas' | 'manual_review';
  status: 'pending' | 'active';
  cfHostnameId: string;
  error?: string;
  message: string;
}

const SAAS_SETTING_KEYS = [
  'cf_saas_zone_id',
  'cf_saas_api_token',
  'saas_cname_target',
  'neutral_base_domain',
] as const;

/** 使用 Drizzle ORM 读取 Cloudflare for SaaS 域名接入配置 */
export async function getCloudflareSaasConfig(env: Env): Promise<CloudflareSaasConfig> {
  const db = createDb(env.DB);
  const rows = await db
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, [...SAAS_SETTING_KEYS]));

  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value || '';

  return {
    zoneId: (map.cf_saas_zone_id || '').trim(),
    apiToken: await readSiteCredential(env, 'cf_saas_api_token', map.cf_saas_api_token || ''),
    cnameTarget: normalizeHostname(map.saas_cname_target || ''),
    neutralBaseDomain: normalizeHostname(map.neutral_base_domain || ''),
  };
}

const RESERVED_CUSTOM_DOMAIN_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.invalid',
  '.arpa',
  '.onion',
  '.workers.dev',
  '.pages.dev',
] as const;

const RESERVED_CUSTOM_DOMAIN_EXACT = new Set(['localhost', 'workers.dev', 'pages.dev']);

/** 规范化用户输入的自定义域名（剥离协议、用户凭据、路径/查询/锚点、端口与 FQDN 尾部点号） */
export function normalizeHostname(input: string): string {
  const stripped = input
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^[^/?#@]+@/, '')
    .replace(/[/?#].*$/, '');
  if (stripped.startsWith('[')) {
    const endBracket = stripped.indexOf(']');
    return endBracket > 0 ? stripped.slice(0, endBracket + 1) : stripped;
  }
  return stripped.replace(/:\d+$/, '').replace(/\.+$/, '');
}

/** 规范化 http(s) Origin（严格校验 http(s) 协议与非空主机名，剥离 FQDN 尾部点号并统一小写主机名，保留非默认端口） */
export function canonicalizeHttpOrigin(rawOrigin: string): string {
  const parsed = new URL(rawOrigin);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported origin protocol: ${parsed.protocol}`);
  }
  const cleanHost = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!cleanHost) {
    throw new Error('Origin hostname is required');
  }
  const portSuffix = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${cleanHost}${portSuffix}`;
}

/** 校验自定义域名格式（拒绝 IP、localhost、保留内部域及 Cloudflare 共享 *.workers.dev / *.pages.dev 后缀，支持 Punycode IDN） */
export function isValidCustomDomain(hostname: string): boolean {
  if (!hostname || hostname.length < 4 || hostname.length > 253) return false;
  if (
    hostname.includes(':') ||
    hostname.includes('[') ||
    RESERVED_CUSTOM_DOMAIN_EXACT.has(hostname) ||
    RESERVED_CUSTOM_DOMAIN_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
    /^\d+\.\d+\.\d+\.\d+$/.test(hostname)
  ) {
    return false;
  }
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24}|xn--[a-z0-9](?:[a-z0-9-]{0,57}[a-z0-9])?)$/.test(
    hostname
  );
}

const DOMAIN_EXPIRY_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:([T ])(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** 严格解析域名到期时间戳（毫秒）：校验真实日历日期防 2月31日滚转，且统一无时区后缀按 UTC 处理 */
function parseDomainExpiryMs(raw: string): number | null {
  const m = DOMAIN_EXPIRY_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hasTime = Boolean(m[4]);
  const hour = hasTime ? Number(m[5]) : 23;
  const minute = hasTime ? Number(m[6]) : 59;
  const second = hasTime ? (m[7] !== undefined ? Number(m[7]) : 0) : 59;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() + 1 !== month ||
    calCheck.getUTCDate() !== day
  ) {
    return null;
  }
  const tz = m[9];
  const normalizedTz = tz ? (tz === 'Z' || tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`) : 'Z';
  const frac = m[8] ? `.${m[8].slice(0, 3).padEnd(3, '0')}` : '';
  const iso = `${m[1]}-${m[2]}-${m[3]}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}${frac}${normalizedTz}`;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : null;
}

/** 校验并将域名授权到期时间标准化为 UTC SQL 格式（YYYY-MM-DD HH:MM:SS），消除 ISO 'T' 在 SQLite 字符串比较中的排序偏差 */
export function normalizeDomainExpiryUtcSql(raw?: string | null): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  const ts = parseDomainExpiryMs(trimmed);
  if (ts === null) {
    throw Errors.validation('域名授权到期时间格式无效，请检查年月日时分秒是否合法');
  }
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
}

/** 判定域名授权是否已到期（非空但格式损坏的时间戳按 Fail-Closed 视为已失效） */
export function isDomainExpiryPassed(expiresAt?: string | null, nowMs = Date.now()): boolean {
  const trimmed = (expiresAt || '').trim();
  if (!trimmed) return false;
  const ts = parseDomainExpiryMs(trimmed);
  if (ts === null) return true;
  return ts <= nowMs;
}

/** 向 Cloudflare for SaaS 注册或同步代理分站自定义主机名与 SSL 状态 */
export async function registerOrSyncCustomHostname(
  env: Env,
  hostname: string,
  existingCfHostnameId?: string | null
): Promise<CustomHostnameSyncResult> {
  const cfg = await getCloudflareSaasConfig(env);
  if (!cfg.zoneId || !cfg.apiToken) {
    return {
      mode: 'manual_review',
      status: 'pending',
      cfHostnameId: '',
      message: '已提交独立域名绑定申请，等待平台审核激活（或配置 Cloudflare for SaaS 自动签发 SSL）。',
    };
  }

  try {
    if (existingCfHostnameId) {
      const checkRes = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cfg.zoneId)}/custom_hostnames/${encodeURIComponent(existingCfHostnameId)}`,
        {
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
          headers: {
            Authorization: `Bearer ${cfg.apiToken}`,
            'Content-Type': 'application/json',
          },
        }
      );
      if (isRedirectStatus(checkRes.status) || !checkRes.ok) {
        void checkRes.body?.cancel();
      } else {
        const data = (await checkRes.json()) as {
          success?: boolean;
          result?: { id?: string; hostname?: string; status?: string; ssl?: { status?: string } };
        };
        if (data.success && data.result && normalizeHostname(data.result.hostname || '') === hostname) {
          const active = data.result.status === 'active' && data.result.ssl?.status === 'active';
          return {
            mode: 'cloudflare_saas',
            status: active ? 'active' : 'pending',
            cfHostnameId: data.result.id || existingCfHostnameId,
            message: active
              ? 'Cloudflare for SaaS 域名与 SSL 证书均已生效。'
              : `Cloudflare 正在验证 CNAME 并签发 SSL（域名状态: ${data.result.status || 'pending'}，SSL: ${data.result.ssl?.status || 'initializing'}）。`,
          };
        }
      }
    }

    const createRes = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cfg.zoneId)}/custom_hostnames`,
      {
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          hostname,
          ssl: {
            method: 'http',
            type: 'dv',
            settings: {
              min_tls_version: '1.2',
            },
          },
        }),
      }
    );

    if (isRedirectStatus(createRes.status)) {
      void createRes.body?.cancel();
      return {
        mode: 'cloudflare_saas',
        status: 'pending',
        cfHostnameId: existingCfHostnameId || '',
        error: `Cloudflare API 意外重定向 (${createRes.status})`,
        message: '已保存域名，但调用 Cloudflare for SaaS 时发生异常重定向，已安全中止。',
      };
    }

    const payload = (await createRes.json().catch(() => ({}))) as {
      success?: boolean;
      result?: { id?: string; status?: string; ssl?: { status?: string } };
      errors?: Array<{ message?: string; code?: number }>;
    };

    if (!createRes.ok || !payload.success || !payload.result?.id) {
      const errMsg = payload.errors?.[0]?.message || `Cloudflare API HTTP ${createRes.status}`;
      return {
        mode: 'cloudflare_saas',
        status: 'pending',
        cfHostnameId: existingCfHostnameId || '',
        error: errMsg,
        message: `已保存域名，但调用 Cloudflare for SaaS 失败：${errMsg}`,
      };
    }

    const active = payload.result.status === 'active' && payload.result.ssl?.status === 'active';
    return {
      mode: 'cloudflare_saas',
      status: active ? 'active' : 'pending',
      cfHostnameId: payload.result.id,
      message: active
        ? 'Cloudflare for SaaS 绑定并签发独立 SSL 证书成功！'
        : '已提交至 Cloudflare for SaaS，请在您的域名解析面板配置 CNAME 指向接入域，系统将在解析生效后自动签发独立 SSL。',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '网络异常';
    return {
      mode: 'cloudflare_saas',
      status: 'pending',
      cfHostnameId: existingCfHostnameId || '',
      error: msg,
      message: `已保存独立域名，自动调用 Cloudflare API 时遇到网络异常（${msg}），可稍后重试同步或联系审核。`,
    };
  }
}

/** 清理 Cloudflare for SaaS 自定义主机名（非致命操作） */
export async function deleteCloudflareCustomHostname(env: Env, cfHostnameId: string): Promise<void> {
  if (!cfHostnameId) return;
  const cfg = await getCloudflareSaasConfig(env);
  if (!cfg.zoneId || !cfg.apiToken) return;
  try {
    const delRes = await fetch(
      `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(cfg.zoneId)}/custom_hostnames/${encodeURIComponent(cfHostnameId)}`,
      {
        method: 'DELETE',
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${cfg.apiToken}`,
          'Content-Type': 'application/json',
        },
      }
    );
    void delRes.body?.cancel();
  } catch {
    // 清理失败不阻断业务主流程
  }
}
