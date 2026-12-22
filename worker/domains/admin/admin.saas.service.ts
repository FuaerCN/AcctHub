import type { Env } from '../../env';
import { getCloudflareSaasConfig, isValidCustomDomain, normalizeHostname } from '../../infra/cloudflare-saas';
import { maskSecret } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { sealSiteCredential } from '../../infra/site-credential';
import { listActiveOrPendingCustomDomainHostnamesRepo } from '../tenant/domain-auth.repo';
import { getGlobalSaasPolicyRepo, parseHostnameList } from '../tenant/tenant-settings.repo';
import { upsertSiteSettingRepo } from './admin.catalog.repo';

function sanitizeOptionalSaasDomain(raw: string, label: string): string {
  const cleaned = normalizeHostname(raw);
  if (!cleaned) return '';
  if (!isValidCustomDomain(cleaned)) {
    throw Errors.validation(`${label}格式无效，请填写合法的独立域名（如 edge.yourdomain.com）`);
  }
  return cleaned;
}

function isSameOrRelatedDomain(a: string, b: string): boolean {
  if (!a || !b) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

function assertDisjointSaasDomains(params: {
  mainHostnames: string[];
  neutralBaseDomain: string;
  cnameTarget: string;
  existingTenantDomains?: string[];
}): void {
  const { mainHostnames, neutralBaseDomain, cnameTarget, existingTenantDomains = [] } = params;
  if (neutralBaseDomain && cnameTarget && isSameOrRelatedDomain(neutralBaseDomain, cnameTarget)) {
    throw Errors.validation(
      '免费二级域基座与 SaaS CNAME 接入域不能相同或互为子域名，否则将触发反溯源 404 拦截'
    );
  }
  if (cnameTarget) {
    if (mainHostnames.some((h) => isSameOrRelatedDomain(h, cnameTarget))) {
      throw Errors.validation('主站白名单域名不能与 SaaS CNAME 接入域相同或互为父子域名');
    }
    const tenantCnameConflict = existingTenantDomains.find((t) => isSameOrRelatedDomain(t, cnameTarget));
    if (tenantCnameConflict) {
      throw Errors.validation(
        `SaaS CNAME 接入域与已绑定分站独立域名「${tenantCnameConflict}」冲突，将导致该分站触发反溯源 404 拦截`
      );
    }
  }
  if (neutralBaseDomain) {
    if (mainHostnames.some((h) => isSameOrRelatedDomain(h, neutralBaseDomain))) {
      throw Errors.validation(
        '主站白名单域名不能与免费二级域基座相同或互为父子域名，否则将触发分站泛子域劫持'
      );
    }
    const tenantNeutralConflict = existingTenantDomains.find((t) =>
      isSameOrRelatedDomain(t, neutralBaseDomain)
    );
    if (tenantNeutralConflict) {
      throw Errors.validation(
        `免费二级域基座与已绑定分站独立域名「${tenantNeutralConflict}」冲突，请更换二级域基座`
      );
    }
  }
  if (existingTenantDomains.length > 0 && mainHostnames.length > 0) {
    const mainTenantConflict = mainHostnames.find((h) =>
      existingTenantDomains.some((t) => isSameOrRelatedDomain(h, t))
    );
    if (mainTenantConflict) {
      throw Errors.validation(
        `主站白名单域名「${mainTenantConflict}」与已绑定分站独立域名相同或互为父子域名，不可重叠`
      );
    }
  }
}

/** 更新反溯源中性域、Cloudflare for SaaS、开户抽成与代理提现手续费比例 */
export async function updateSaasConfig(
  env: Env,
  body: {
    neutral_base_domain?: string;
    saas_cname_target?: string;
    cf_saas_zone_id?: string;
    cf_saas_api_token?: string;
    clear_cf_token?: boolean;
    agent_signup_platform_fee_pct?: number;
    agent_withdrawal_fee_pct?: number;
  }
) {
  const db = createDb(env.DB);
  const [curCfg, curPolicy, existingTenantDomains] = await Promise.all([
    getCloudflareSaasConfig(env),
    getGlobalSaasPolicyRepo(db, env.MAIN_HOSTNAMES),
    listActiveOrPendingCustomDomainHostnamesRepo(db),
  ]);

  const nextNeutral =
    body.neutral_base_domain !== undefined
      ? sanitizeOptionalSaasDomain(body.neutral_base_domain, '免费二级域基座')
      : curCfg.neutralBaseDomain;
  const nextCname =
    body.saas_cname_target !== undefined
      ? sanitizeOptionalSaasDomain(body.saas_cname_target, 'SaaS CNAME 接入域')
      : curCfg.cnameTarget;

  assertDisjointSaasDomains({
    mainHostnames: curPolicy.mainHostnames,
    neutralBaseDomain: nextNeutral,
    cnameTarget: nextCname,
    existingTenantDomains,
  });

  if (body.neutral_base_domain !== undefined) {
    await upsertSiteSettingRepo(db, 'neutral_base_domain', nextNeutral);
  }
  if (body.saas_cname_target !== undefined) {
    await upsertSiteSettingRepo(db, 'saas_cname_target', nextCname);
  }
  if (body.cf_saas_zone_id !== undefined) {
    await upsertSiteSettingRepo(db, 'cf_saas_zone_id', body.cf_saas_zone_id.trim());
  }
  if (body.clear_cf_token) {
    await upsertSiteSettingRepo(db, 'cf_saas_api_token', '');
  } else if (body.cf_saas_api_token?.trim()) {
    const token = await sealSiteCredential(env, 'cf_saas_api_token', body.cf_saas_api_token.trim());
    await upsertSiteSettingRepo(db, 'cf_saas_api_token', token);
  }
  if (body.agent_signup_platform_fee_pct !== undefined) {
    const pct = Math.min(80, Math.max(0, Number(body.agent_signup_platform_fee_pct) || 0));
    await upsertSiteSettingRepo(db, 'agent_signup_platform_fee_pct', String(pct));
  }
  if (body.agent_withdrawal_fee_pct !== undefined) {
    const wdPct = Number(Math.min(30, Math.max(0, Number(body.agent_withdrawal_fee_pct) || 0)).toFixed(2));
    await upsertSiteSettingRepo(db, 'agent_withdrawal_fee_pct', String(wdPct));
  }
  bumpEdgeCacheVersion({ scope: 'bootstrap' });
  return { ok: true };
}

/** 读取主站全局 SaaS 多租户策略（主站白名单、私有商品/自有收款开关、域名配置） */
export async function getAdminSaasPolicy(env: Env) {
  const db = createDb(env.DB);
  const [policy, saasCfg] = await Promise.all([
    getGlobalSaasPolicyRepo(db, env.MAIN_HOSTNAMES),
    getCloudflareSaasConfig(env),
  ]);
  return {
    main_hostnames: policy.mainHostnames.join(', '),
    saas_allow_private_products_global: policy.allowPrivateProductsGlobal,
    saas_allow_own_payment_global: policy.allowOwnPaymentGlobal,
    private_product_platform_fee_pct: policy.privateProductPlatformFeePct,
    neutral_base_domain: saasCfg.neutralBaseDomain,
    saas_cname_target: saasCfg.cnameTarget,
    cf_saas_zone_id: saasCfg.zoneId,
    cf_saas_has_token: Boolean(saasCfg.apiToken),
    cf_saas_token_masked: maskSecret(saasCfg.apiToken),
  };
}

/** 更新主站全局 SaaS 多租户策略与开关 */
export async function updateAdminSaasPolicy(
  env: Env,
  body: {
    main_hostnames?: string;
    saas_allow_private_products_global?: boolean;
    saas_allow_own_payment_global?: boolean;
    private_product_platform_fee_pct?: number;
    neutral_base_domain?: string;
    saas_cname_target?: string;
    cf_saas_zone_id?: string;
    cf_saas_api_token?: string;
    clear_cf_saas_token?: boolean;
  }
) {
  const db = createDb(env.DB);
  const parsedHosts = body.main_hostnames !== undefined ? parseHostnameList(body.main_hostnames) : undefined;
  if (parsedHosts) {
    for (const h of parsedHosts) {
      if (!isValidCustomDomain(h)) {
        throw Errors.validation(`主站白名单域名「${h}」格式无效，请填写合法域名`);
      }
    }
  }
  const hasDomainField =
    parsedHosts !== undefined ||
    body.neutral_base_domain !== undefined ||
    body.saas_cname_target !== undefined;
  if (hasDomainField) {
    const [curCfg, curPolicy, existingTenantDomains] = await Promise.all([
      getCloudflareSaasConfig(env),
      getGlobalSaasPolicyRepo(db, env.MAIN_HOSTNAMES),
      listActiveOrPendingCustomDomainHostnamesRepo(db),
    ]);
    const nextMainHostnames =
      parsedHosts !== undefined
        ? [...new Set([...parseHostnameList(env.MAIN_HOSTNAMES), ...parsedHosts])]
        : curPolicy.mainHostnames;
    const nextNeutral =
      body.neutral_base_domain !== undefined
        ? sanitizeOptionalSaasDomain(body.neutral_base_domain, '免费二级域基座')
        : curCfg.neutralBaseDomain;
    const nextCname =
      body.saas_cname_target !== undefined
        ? sanitizeOptionalSaasDomain(body.saas_cname_target, 'SaaS CNAME 接入域')
        : curCfg.cnameTarget;
    assertDisjointSaasDomains({
      mainHostnames: nextMainHostnames,
      neutralBaseDomain: nextNeutral,
      cnameTarget: nextCname,
      existingTenantDomains,
    });
  }
  if (parsedHosts !== undefined) {
    await upsertSiteSettingRepo(db, 'main_hostnames', parsedHosts.join(','));
  }
  if (body.saas_allow_own_payment_global !== undefined) {
    await upsertSiteSettingRepo(
      db,
      'saas_allow_own_payment_global',
      body.saas_allow_own_payment_global ? '1' : '0'
    );
    // 合规强绑定：全局关闭自有收款时底层强制同步关闭全局私有商品
    if (!body.saas_allow_own_payment_global) {
      await upsertSiteSettingRepo(db, 'saas_allow_private_products_global', '0');
    }
  }
  if (body.saas_allow_private_products_global !== undefined && body.saas_allow_own_payment_global !== false) {
    await upsertSiteSettingRepo(
      db,
      'saas_allow_private_products_global',
      body.saas_allow_private_products_global ? '1' : '0'
    );
  }
  if (body.private_product_platform_fee_pct !== undefined) {
    const pct = Math.min(50, Math.max(0, Number(body.private_product_platform_fee_pct) || 0));
    await upsertSiteSettingRepo(db, 'private_product_platform_fee_pct', String(pct));
  }
  await updateSaasConfig(env, {
    neutral_base_domain: body.neutral_base_domain,
    saas_cname_target: body.saas_cname_target,
    cf_saas_zone_id: body.cf_saas_zone_id,
    cf_saas_api_token: body.cf_saas_api_token,
    clear_cf_token: body.clear_cf_saas_token,
  });
  bumpEdgeCacheVersion({ scope: ['bootstrap', 'catalog'] });
  return { ok: true, ...(await getAdminSaasPolicy(env)) };
}
