import { and, eq, notExists, sql } from 'drizzle-orm';
import { adminAuditLogs, paymentPlugins, siteSettings, users } from '../../db/schema/core';
import type { AppDatabase } from '../../infra/db';

export async function getSetupCompletionRepo(db: AppDatabase): Promise<boolean> {
  const [row] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, 'system_initialized'))
    .limit(1);
  return row?.value === '1';
}

export async function getSetupAdminsRepo(db: AppDatabase) {
  return db
    .select({
      id: users.id,
      email: users.email,
      passwordHash: users.passwordHash,
      role: users.role,
      status: users.status,
      totpEnabled: users.totpEnabled,
      totpSecretEnc: users.totpSecretEnc,
    })
    .from(users)
    .where(and(eq(users.siteAgentId, 0), eq(users.role, 'admin')))
    .limit(2);
}

const productionPlugins = [
  {
    id: 'epay',
    name: '易支付聚合收银台（支付宝 / 微信）',
    description: '标准 MD5 签名发单与异步回调核销',
    enabled: 0,
    configJson: JSON.stringify({ api_url: '', pid: '', key: '', pay_type: 'alipay' }),
  },
  {
    id: 'stripe',
    name: 'Stripe Checkout 国际信用卡',
    description: '全球 Visa / Mastercard / Apple Pay 托管收单',
    enabled: 0,
    configJson: JSON.stringify({
      publishable_key: '',
      secret_key: '',
      webhook_secret: '',
      currency: 'usd',
      usd_cny_rate: '7.2',
      hkd_cny_rate: '',
    }),
  },
  {
    id: 'usdt_trc20',
    name: 'USDT-TRC20 链上自动收款',
    description: '动态唯一 4 位小数防撞单与波场自动核单',
    enabled: 0,
    configJson: JSON.stringify({
      wallet_address: '',
      usdt_cny_rate: '7.25',
      rate_markup: '0.02',
      auto_fx: 'true',
      trongrid_api_key: '',
    }),
  },
  {
    id: 'alipay_f2f',
    name: '支付宝官方当面付（RSA2 扫码）',
    description: '直连支付宝官方预下单接口生成收款二维码，纯边缘 RSA2 签名验签',
    enabled: 0,
    configJson: JSON.stringify({
      app_id: '',
      private_key: '',
      alipay_public_key: '',
      gateway_url: 'https://openapi.alipay.com/gateway.do',
    }),
  },
  {
    id: 'usdt_bep20',
    name: 'USDT BEP20（BSC 币安智能链）',
    description: '低 Gas 费 BSC 链上 4 位尾数防撞单与自动核单',
    enabled: 0,
    configJson: JSON.stringify({
      wallet_address: '',
      usdt_cny_rate: '7.25',
      rate_markup: '0.02',
      auto_fx: 'true',
      explorer_api_key: '',
    }),
  },
  {
    id: 'usdt_erc20',
    name: 'USDT ERC20（以太坊主网）',
    description: '以太坊主网 4 位尾数防撞单与链上自动核单',
    enabled: 0,
    configJson: JSON.stringify({
      wallet_address: '',
      usdt_cny_rate: '7.25',
      rate_markup: '0.02',
      auto_fx: 'true',
      explorer_api_key: '',
    }),
  },
];

interface SetupAdmin {
  id: number;
  email: string;
  display_name: string;
  balance: number;
  total_recharged: number;
}

/** D1 依序提交整批语句，任一语句失败即回滚。批次内部重新校验凭据与安装状态。 */
export async function commitSystemSetupRepo(
  db: AppDatabase,
  input: {
    email: string;
    displayName: string;
    passwordHash: string;
    resume: boolean;
    brandName: string;
    brandTagline: string;
    ip: string;
    userAgent: string;
  }
): Promise<SetupAdmin | null> {
  const { email, passwordHash } = input;
  const pendingCond = notExists(
    db
      .select({ key: siteSettings.key })
      .from(siteSettings)
      .where(and(eq(siteSettings.key, 'system_initialized'), eq(siteSettings.value, '1')))
  );
  const existingAdminCond = and(eq(users.siteAgentId, 0), eq(users.role, 'admin'));
  const eligibleAdminCond = and(
    eq(users.siteAgentId, 0),
    eq(users.role, 'admin'),
    eq(users.status, 'active'),
    eq(users.email, email),
    eq(users.passwordHash, passwordHash),
    sql`(SELECT count(*) FROM ${users} WHERE site_agent_id = 0 AND role = 'admin') = 1`,
    pendingCond
  );

  const settingsEntries: Array<[string, string]> = [
    ['brand_name', input.brandName],
    ['brand_tagline', input.brandTagline],
    ['brand_tagline_en', input.brandTagline],
    ['announcement_banner', '欢迎光临 · 极速自动交付平台已就绪'],
    ['announcement_banner_en', 'Welcome · Automated digital fulfillment storefront is ready.'],
  ];

  // 第一步：非续办模式且尚无管理员时条件插入超级管理员账号（纯 Drizzle INSERT...SELECT，id 传 NULL 触发自增）
  const insertAdminStmt = db.insert(users).select(
    db
      .select({
        id: sql<number>`NULL`.as('id'),
        siteAgentId: sql<number>`0`.as('site_agent_id'),
        email: sql<string>`${email}`.as('email'),
        displayName: sql<string>`${input.displayName}`.as('display_name'),
        passwordHash: sql<string>`${passwordHash}`.as('password_hash'),
        sessionVersion: sql<number>`0`.as('session_version'),
        role: sql<string>`'admin'`.as('role'),
        balance: sql<number>`0`.as('balance'),
        totalRecharged: sql<number>`0`.as('total_recharged'),
        referralCode: sql<string | null>`NULL`.as('referral_code'),
        referredByUserId: sql<number | null>`NULL`.as('referred_by_user_id'),
        promoBalance: sql<number>`0`.as('promo_balance'),
        createdAt: sql<string>`datetime('now')`.as('created_at'),
        status: sql<string>`'active'`.as('status'),
        statusNote: sql<string>`''`.as('status_note'),
        totpSecretEnc: sql<string>`''`.as('totp_secret_enc'),
        totpEnabled: sql<number>`0`.as('totp_enabled'),
      })
      .from(sql`(SELECT 1)`)
      .where(
        and(
          sql`${input.resume ? 0 : 1}`,
          pendingCond,
          notExists(db.select({ id: users.id }).from(users).where(existingAdminCond))
        )
      )
  );

  // 第二步：在同一 D1 批次内复验并读取唯一合法管理员行
  const selectAdminStmt = db
    .select({
      id: users.id,
      email: users.email,
      display_name: users.displayName,
      balance: users.balance,
      total_recharged: users.totalRecharged,
    })
    .from(users)
    .where(eligibleAdminCond);

  // 第三步：写入品牌与公告初始配置（续办模式下不覆盖管理员已修改的值）
  const settingsStmts = settingsEntries.map(([key, value]) => {
    const baseInsert = db.insert(siteSettings).select(
      db
        .select({
          key: sql<string>`${key}`.as('key'),
          value: sql<string>`${value}`.as('value'),
          updatedAt: sql<string>`datetime('now')`.as('updated_at'),
        })
        .from(users)
        .where(eligibleAdminCond)
    );
    return input.resume
      ? baseInsert.onConflictDoNothing({ target: siteSettings.key })
      : baseInsert.onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: sql`excluded.value`, updatedAt: sql`datetime('now')` },
        });
  });

  // 第四步：初始化生产支付通道插件
  const pluginStmts = productionPlugins.map((plugin) =>
    db
      .insert(paymentPlugins)
      .select(
        db
          .select({
            id: sql<string>`${plugin.id}`.as('id'),
            name: sql<string>`${plugin.name}`.as('name'),
            description: sql<string>`${plugin.description}`.as('description'),
            enabled: sql<number>`${plugin.enabled}`.as('enabled'),
            configJson: sql<string>`${plugin.configJson}`.as('config_json'),
            updatedAt: sql<string>`datetime('now')`.as('updated_at'),
          })
          .from(users)
          .where(eligibleAdminCond)
      )
      .onConflictDoNothing({ target: paymentPlugins.id })
  );

  // 第五步：写入系统初始化审计日志
  const auditStmt = db.insert(adminAuditLogs).select(
    db
      .select({
        id: sql<number>`NULL`.as('id'),
        actorUserId: users.id,
        actorEmail: sql<string>`substr(${users.email}, 1, 120)`.as('actor_email'),
        actorRole: sql<string>`'admin'`.as('actor_role'),
        action: sql<string>`'setup.initialize'`.as('action'),
        targetType: sql<string>`'system'`.as('target_type'),
        targetId: sql<string>`CAST(${users.id} AS TEXT)`.as('target_id'),
        summary: sql<string>`${`完成系统冷启动初始化（品牌：${input.brandName}）`}`.as('summary'),
        beforeJson: sql<string>`'{}'`.as('before_json'),
        afterJson: sql<string>`${JSON.stringify({ admin_email: email, brand_name: input.brandName })}`.as(
          'after_json'
        ),
        ip: sql<string>`${input.ip.slice(0, 64)}`.as('ip'),
        userAgent: sql<string>`${input.userAgent.slice(0, 200)}`.as('user_agent'),
        requestId: sql<string>`''`.as('request_id'),
        createdAt: sql<string>`datetime('now')`.as('created_at'),
      })
      .from(users)
      .where(eligibleAdminCond)
  );

  // 第六步：标记系统已完成初始化
  const initializedStmt = db
    .insert(siteSettings)
    .select(
      db
        .select({
          key: sql<string>`'system_initialized'`.as('key'),
          value: sql<string>`'1'`.as('value'),
          updatedAt: sql<string>`datetime('now')`.as('updated_at'),
        })
        .from(users)
        .where(eligibleAdminCond)
    )
    .onConflictDoUpdate({
      target: siteSettings.key,
      set: { value: sql`excluded.value`, updatedAt: sql`datetime('now')` },
    });

  const [, adminRows] = await db.batch([
    insertAdminStmt,
    selectAdminStmt,
    ...settingsStmts,
    ...pluginStmts,
    auditStmt,
    initializedStmt,
  ]);
  return adminRows[0] ?? null;
}
