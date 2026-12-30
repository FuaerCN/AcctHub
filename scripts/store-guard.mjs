import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { sqlGuard } from './store-guard-sql.mjs';

const rules = {
  'packages/developer': [
    'packages/contracts',
    'packages/reseller',
    'packages/database',
    'packages/store',
    'packages/support',
  ],
  'packages/database': [],
  'packages/keys': [],
  'packages/money': [],
  'packages/contracts': ['packages/money'],
  'packages/ledger': [],
  'packages/jobs': [],
  'packages/identity': ['packages/contracts', 'packages/keys', 'packages/mail', 'packages/referrals'],
  'packages/finance': ['packages/ledger', 'packages/money', 'packages/contracts'],
  'packages/store': [
    'packages/database',
    'packages/keys',
    'packages/finance',
    'packages/money',
    'packages/contracts',
    'packages/ledger',
    'packages/jobs',
  ],
  'apps/web': ['packages/fx', 'packages/contracts', 'packages/money'],
  'packages/support': ['packages/store', 'packages/ledger', 'packages/finance'],
  'packages/reseller': ['packages/contracts', 'packages/store', 'packages/database'],
  'packages/payments': ['packages/store', 'packages/ledger', 'packages/money'],
  'packages/group': ['packages/contracts', 'packages/store'],
  'packages/upstream': ['packages/support', 'packages/money', 'packages/store', 'packages/ledger'],
  'packages/sites': ['packages/contracts'],
  'packages/alipay': ['packages/store', 'packages/ledger', 'packages/money'],
  'packages/bundles': ['packages/contracts', 'packages/store', 'packages/money'],
  'packages/usdt': ['packages/finance', 'packages/store', 'packages/ledger', 'packages/money'],
  'packages/oidc': ['packages/identity'],
  'packages/locales': [],
  'packages/returns': [
    'packages/finance',
    'packages/money',
    'packages/alipay',
    'packages/epay',
    'packages/ledger',
    'packages/payments',
  ],
  'packages/branches': [
    'packages/finance',
    'packages/identity',
    'packages/sites',
    'packages/tiers',
    'packages/store',
  ],
  'packages/audit': [],
  'packages/operations': ['packages/mail', 'packages/store', 'packages/finance'],
  'packages/fx': [],
  'packages/seats': ['packages/mail'],
  'packages/hooks': [],
  'packages/content': ['packages/mail'],
  'packages/mail': ['packages/keys'],
  'packages/referrals': ['packages/money', 'packages/finance', 'packages/store'],
  'packages/epay': ['packages/store', 'packages/ledger', 'packages/money'],
  'packages/pricing': ['packages/contracts', 'packages/store'],
  'packages/tiers': ['packages/ledger', 'packages/finance'],
  'packages/assets': ['packages/contracts', 'packages/store'],
  'apps/api': [
    'packages/developer',
    'packages/assets',
    'packages/database',
    'packages/keys',
    'packages/tiers',
    'packages/fx',
    'packages/seats',
    'packages/audit',
    'packages/operations',
    'packages/hooks',
    'packages/branches',
    'packages/content',
    'packages/oidc',
    'packages/locales',
    'packages/returns',
    'packages/usdt',
    'packages/mail',
    'packages/referrals',
    'packages/epay',
    'packages/pricing',
    'packages/sites',
    'packages/alipay',
    'packages/bundles',
    'packages/group',
    'packages/upstream',
    'packages/reseller',
    'packages/payments',
    'packages/support',
    'packages/money',
    'packages/finance',
    'packages/identity',
    'packages/store',
    'packages/contracts',
  ],
  'apps/jobs': [
    'packages/sites',
    'packages/upstream',
    'packages/operations',
    'packages/store',
    'packages/database',
    'packages/keys',
    'packages/usdt',
    'packages/seats',
    'packages/hooks',
    'packages/content',
    'packages/returns',
    'packages/mail',
    'packages/jobs',
    'packages/payments',
    'packages/group',
    'packages/finance',
  ],
};
// 关键事实可由写入方读取，其他领域的读取依赖必须显式登记。
const writers = {
  order_blocks: ['packages/store'],
  member_password_changes: ['packages/identity'],
  branch_escalations: ['packages/support'],
  oidc_switches: ['packages/oidc'],
  stock_access_events: ['packages/store'],
  authenticator_items: ['packages/identity', 'packages/keys'],
  branch_domains: ['packages/branches'],
  branch_policy: ['packages/branches'],
  branch_payments: ['packages/branches'],
  listing_policies: ['packages/store'],
  listing_decisions: ['packages/store'],
  upstream_permissions: ['packages/upstream'],
  upstream_blocked: [],
  branch_directory: [],
  shop_plans: ['packages/branches'],
  shop_fee_rules: ['packages/branches'],
  shop_fees: ['packages/finance'],
  branch_controls: ['packages/branches'],
  integration_settings: ['packages/mail', 'packages/keys'],
  integration_deliveries: ['packages/mail'],
  upstream_rescues: ['packages/upstream'],
  listing_schedules: ['packages/sites'],
  shop_navigation: ['packages/sites'],
  promotion_actions: ['packages/store'],
  coupons: ['packages/store'],
  vouchers: ['packages/store'],
  branch_preferences: ['packages/branches'],
  upstream_route_changes: ['packages/upstream'],
  upstream_source_settings: ['packages/upstream'],
  upstream_sync_logs: ['packages/upstream'],
  upstream_item_settings: ['packages/upstream'],
  delivery_holds: ['packages/store'],
  member_removals: ['packages/finance'],
  refund_policies: ['packages/finance'],
  refund_dispatch: ['packages/finance'],
  account_sso: ['packages/identity'],
  support_tickets: ['packages/support'],
  support_messages: ['packages/support'],
  checkout_refunds: ['packages/finance'],
  support_events: ['packages/support'],
  support_credits: ['packages/support'],
  developer_apps: ['packages/developer'],
  developer_calls: ['packages/developer'],
  developer_sandbox: ['packages/developer'],
  developer_orders: ['packages/developer'],
  purchase_forms: ['packages/store'],
  purchase_answers: ['packages/store'],
  purchase_answer_reads: ['packages/store'],
  notifications: ['packages/operations', 'packages/content'],
  notification_reads: ['packages/operations'],
  price_alerts: ['packages/operations'],
  product_visits: ['packages/operations'],
  visit_starts: ['packages/operations'],
  product_views: ['packages/operations'],
  staff_assignments: ['packages/identity'],
  asset_rules: ['packages/assets'],
  asset_favorites: ['packages/assets'],
  asset_renewals: ['packages/assets'],
  asset_devices: ['packages/assets'],
  asset_downloads: ['packages/assets'],
  guest_settings: ['packages/store'],
  guest_products: ['packages/store'],
  guest_branch_limits: ['packages/store'],
  consignment_offers: ['packages/store'],
  consignment_orders: ['packages/store'],
  prepurchase_policies: ['packages/store'],
  prepurchase_receipts: ['packages/store'],
  supply_agreements: ['packages/store'],
  supply_price_changes: ['packages/store'],
  capital_moves: ['packages/store'],
  branch_capital: ['packages/store'],
  wallet_carts: ['packages/store'],
  supply_steps: ['packages/store'],
  supply_refunds: ['packages/store'],
  order_rebates: [],
  partnership_ledger: [],
  partial_refunds: ['packages/returns'],
  partial_fee_returns: [],
  partial_ledger: [],
  processing_fees: ['packages/finance'],
  owner_fee_expenses: [],
  payment_parts: [],
  payment_margins: [],
  order_charges: [],
  incentive_returns: [],
  collection_rules: ['packages/branches'],
  collection_events: [],
  shop_settlements: ['packages/store'],
  shop_dues: [],
  settlement_ledger: [],
  resale_offsets: [],
  withheld_fees: [],
  collection_ledger: [],
  portable_ledger: [],
  prepurchase_ledger: [],
  checkout_payments: ['packages/store'],
  inventory_batches: ['packages/store'],
  sellable_cards: [],
  trade_tasks: ['packages/operations'],
  desk_actions: ['packages/operations'],
  customer_notes: ['packages/operations'],
  checkouts: ['packages/store'],
  purchases: ['packages/store'],
  purchase_timeline: ['packages/jobs'],
  jobs: ['packages/jobs'],
  upstream_orders: ['packages/upstream'],
  commission_plan: ['packages/finance'],
  credit_plans: ['packages/finance'],
  member_actions: ['packages/finance'],
  order_reversals: ['packages/finance'],
  topups: ['packages/payments'],
  epay_topups: ['packages/epay'],
  alipay_topups: ['packages/alipay'],
  usdt_topups: ['packages/usdt'],
  auth_limits: ['packages/identity'],
  password_resets: ['packages/identity', 'packages/mail'],
  sessions: ['packages/identity', 'packages/finance'],
  recovery_codes: ['packages/identity'],
  guest_receipts: ['packages/identity', 'packages/store'],
  guest_links: ['packages/identity'],
  guest_codes: ['packages/identity'],
  oidc_links: ['packages/oidc'],
  oidc_flows: ['packages/oidc'],
  ledger_entries: ['packages/ledger'],
  ledger_balances: [],
  withdrawals: ['packages/finance'],
  payout_requests: ['packages/finance'],
  period_checks: ['packages/finance'],
  statement_checks: ['packages/finance'],
  stripe_returns: ['packages/returns'],
  channel_returns: ['packages/returns'],
  usdt_returns: ['packages/usdt'],
  admin_access: ['packages/audit'],
  card_key_tags: ['packages/store'],
  card_rotations: ['packages/store'],
  custody_releases: [],
  data_key_tags: ['packages/keys'],
  data_rotations: ['packages/keys'],
  account_factors: ['packages/identity', 'packages/keys'],
  mail_outbox: ['packages/mail', 'packages/keys'],
  stock_cards: ['packages/store', 'packages/support'],
};
const extraReaders = {
  supply_steps: ['packages/operations'],
  integration_deliveries: ['packages/store'],
  member_password_changes: ['packages/audit'],
  stock_access_events: ['packages/audit'],
  branch_policy: ['packages/store'],
  branch_controls: ['packages/tiers', 'packages/operations', 'packages/store'],
  shop_navigation: ['packages/store'],
  promotion_actions: ['packages/audit'],
  coupons: ['packages/audit'],
  vouchers: ['packages/audit', 'packages/finance'],
  member_removals: ['packages/audit'],
  refund_policies: ['packages/audit'],
  support_tickets: ['packages/upstream', 'packages/store'],
  support_messages: ['packages/store'],
  asset_rules: ['packages/store', 'packages/upstream'],
  support_events: [
    'packages/upstream',
    'packages/store',
    'packages/operations',
    'packages/audit',
    'packages/finance',
    'packages/developer',
  ],
  asset_renewals: ['packages/returns'],
  support_credits: ['packages/store', 'packages/returns', 'packages/finance', 'packages/operations'],
  checkout_refunds: ['packages/operations', 'packages/returns'],
  inventory_batches: [
    'packages/operations',
    'packages/upstream',
    'packages/support',
    'packages/pricing',
    'packages/sites',
  ],
  sellable_cards: [
    'packages/upstream',
    'packages/store',
    'packages/support',
    'packages/pricing',
    'packages/sites',
  ],
  consignment_offers: ['packages/database'],
  consignment_orders: ['packages/branches'],
  partnership_ledger: ['packages/finance'],
  shop_fees: ['packages/store'],
  partial_refunds: ['packages/finance', 'packages/assets', 'packages/support', 'packages/operations'],
  processing_fees: ['packages/operations'],
  owner_fee_expenses: ['packages/finance'],
  payment_parts: [
    'packages/branches',
    'packages/operations',
    'packages/support',
    'packages/store',
    'packages/returns',
    'packages/finance',
  ],
  payment_margins: ['packages/store'],
  order_rebates: ['packages/operations'],
  order_charges: ['packages/finance', 'packages/operations'],
  incentive_returns: ['packages/finance', 'packages/operations', 'packages/returns'],
  partial_fee_returns: ['packages/finance', 'packages/returns', 'packages/store'],
  partial_ledger: ['packages/finance'],
  settlement_ledger: ['packages/finance'],
  shop_dues: ['packages/store'],
  resale_offsets: ['packages/finance'],
  withheld_fees: ['packages/finance'],
  collection_ledger: ['packages/finance'],
  portable_ledger: ['packages/finance'],
  prepurchase_ledger: ['packages/finance'],
  upstream_blocked: ['packages/upstream'],
  branch_directory: ['packages/branches', 'packages/upstream'],
  checkout_payments: [
    'packages/returns',
    'packages/branches',
    'packages/operations',
    'packages/finance',
    'packages/support',
  ],
  checkouts: [
    'packages/returns',
    'packages/identity',
    'packages/finance',
    'packages/assets',
    'packages/sites',
    'packages/operations',
  ],
  credit_plans: ['packages/operations', 'packages/referrals'],
  // 交付邮件按租户、买家、结算号和规格核对收件地址。
  guest_receipts: ['packages/mail'],
  mail_outbox: ['packages/operations'],
  jobs: ['packages/operations'],
  purchases: [
    'packages/returns',
    'packages/upstream',
    'packages/mail',
    'packages/branches',
    'packages/referrals',
    'packages/developer',
    'packages/assets',
    'packages/audit',
    'packages/bundles',
    'packages/finance',
    'packages/group',
    'packages/jobs',
    'packages/operations',
    'packages/reseller',
    'packages/seats',
    'packages/support',
  ],
  upstream_orders: ['packages/store', 'packages/operations', 'packages/audit', 'packages/finance'],
  commission_plan: ['packages/branches', 'packages/operations', 'packages/audit'],
  member_actions: ['packages/audit'],
  order_reversals: [
    'packages/returns',
    'packages/upstream',
    'packages/branches',
    'packages/mail',
    'packages/developer',
    'packages/assets',
    'packages/audit',
    'packages/operations',
    'packages/reseller',
    'packages/seats',
    'packages/store',
    'packages/support',
  ],
  topups: ['packages/operations', 'packages/finance', 'packages/returns'],
  epay_topups: ['packages/operations', 'packages/finance', 'packages/returns'],
  alipay_topups: ['packages/operations', 'packages/finance', 'packages/returns'],
  usdt_topups: ['packages/store', 'packages/operations', 'packages/finance'],
  sessions: ['packages/oidc'],
  ledger_entries: ['packages/operations', 'packages/finance', 'packages/referrals', 'packages/returns'],
  ledger_balances: [
    'packages/operations',
    'packages/finance',
    'packages/ledger',
    'packages/referrals',
    'packages/reseller',
    'packages/store',
  ],
  withdrawals: ['packages/branches', 'packages/audit'],
  payout_requests: ['packages/audit'],
  period_checks: ['packages/audit'],
  statement_checks: ['packages/operations', 'packages/audit'],
  stripe_returns: ['packages/operations', 'packages/audit', 'packages/finance'],
  channel_returns: ['packages/operations', 'packages/audit', 'packages/finance'],
  usdt_returns: ['packages/operations', 'packages/audit', 'packages/finance'],
  card_rotations: ['packages/audit'],
  custody_releases: ['packages/keys', 'packages/store'],
  data_rotations: ['packages/audit'],
  stock_cards: [
    'packages/upstream',
    'packages/branches',
    'packages/operations',
    'packages/pricing',
    'packages/sites',
  ],
};
for (const [table, owners] of [...Object.entries(writers), ...Object.entries(extraReaders)]) {
  if (!Object.hasOwn(writers, table) || owners.some((owner) => !Object.hasOwn(rules, owner))) {
    throw new Error(`关键表归属配置无效 ${table}`);
  }
}
const checked = new Set();
function verifyGraph(owner, path = []) {
  if (checked.has(owner)) return;
  if (!Object.hasOwn(rules, owner) || path.includes(owner))
    throw new Error(['业务依赖图无效', ...path, owner].join(' → '));
  for (const dependency of rules[owner]) verifyGraph(dependency, [...path, owner]);
  checked.add(owner);
}
for (const owner of Object.keys(rules)) verifyGraph(owner);
for (const root of ['packages', 'apps']) {
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.tsx?$/.test(file) || /\.test\.ts$/.test(file)) continue;
    const path = resolve(root, file);
    const owner = `${root}/${file.split(/[\\/]/)[0]}`;
    if (!Object.hasOwn(rules, owner)) throw new Error(`未声明业务边界 ${owner}`);
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    function check(ref, declaration) {
      if (ref.startsWith('.')) {
        const modulePath = relative('.', resolve(dirname(path), ref)).replaceAll('\\', '/');
        if (
          modulePath === 'packages/database/scope.ts' &&
          !(
            relative('.', path).replaceAll('\\', '/') === 'packages/store/consignment.ts' &&
            declaration &&
            ts.isImportDeclaration(declaration) &&
            !declaration.importClause?.name &&
            declaration.importClause?.namedBindings &&
            ts.isNamedImports(declaration.importClause.namedBindings) &&
            declaration.importClause.namedBindings.elements.length === 1 &&
            (
              declaration.importClause.namedBindings.elements[0].propertyName ??
              declaration.importClause.namedBindings.elements[0].name
            ).text === 'atSupplier'
          ) &&
          ![
            'apps/api/app.ts',
            'apps/api/identity.ts',
            'apps/api/main.ts',
            'apps/jobs/main.ts',
            'packages/reseller/index.ts',
            'packages/developer/index.ts',
          ].includes(relative('.', path).replaceAll('\\', '/'))
        )
          throw new Error(`业务模块不能自行切换租户范围 ${path}`);
        const target = modulePath.split('/').slice(0, 2).join('/');
        if (target !== owner && !rules[owner].includes(target))
          throw new Error(`跨域引用违规 ${path} → ${ref}`);
      } else if (
        owner === 'packages/money' ||
        (owner === 'packages/contracts' && ref !== 'zod') ||
        /^@(shared|worker|web)\//.test(ref)
      ) {
        throw new Error(`禁止外部依赖 ${path} → ${ref}`);
      }
    }
    const checkSql = sqlGuard(source, owner, writers, extraReaders);
    function visit(node) {
      checkSql(node);
      checkFieldName(node, owner, path, source);
      if (owner === 'apps/web' && ts.isCallExpression(node)) {
        const callee = node.expression.getText(source).replace(/\s/g, '');
        if (
          /^(?:(?:window|self|globalThis)\.)?(?:alert|confirm|prompt)$|^(?:window|self|globalThis)\[['"](?:alert|confirm|prompt)['"]\]$/.test(
            callee
          )
        )
          throw new Error(`禁止浏览器原生弹窗 ${path}`);
      }
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        check(node.moduleSpecifier.text, node);
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (!node.arguments.length || !ts.isStringLiteralLike(node.arguments[0]))
          throw new Error(`动态依赖必须明确路径 ${path}`);
        check(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}
const keys = await Promise.all(
  ['zh-CN', 'zh-TW', 'en', 'ja', 'ko'].map(async (locale) =>
    Object.keys((await import(`../apps/web/i18n/${locale}.ts`)).default)
      .sort()
      .join(',')
  )
);
if (new Set(keys).size !== 1) throw new Error('商城五语词典键不对称');
console.info('商城静态依赖与词典检查通过');

function checkFieldName(node, owner, path, source) {
  if (
    owner === 'apps/web' &&
    path.replaceAll('\\', '/').includes('classic/src/') &&
    (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
    ['input', 'select', 'textarea', 'dialog'].includes(node.tagName.getText(source))
  ) {
    const attrs = node.attributes.properties;
    if (node.tagName.getText(source) === 'dialog') {
      if (
        !attrs.some(
          (a) =>
            ts.isJsxAttribute(a) &&
            ['aria-label', 'aria-labelledby'].includes(a.name.getText(source)) &&
            a.initializer &&
            (!ts.isStringLiteral(a.initializer) || a.initializer.text.trim())
        )
      )
        throw new Error(`弹窗缺少可访问名称 ${path}`);
      return;
    }
    const named = attrs.some(
      (a) =>
        ts.isJsxSpreadAttribute(a) ||
        (a.name.getText(source) === 'id' &&
          a.initializer &&
          source.text.includes(`htmlFor=${a.initializer.getText(source)}`)) ||
        (['aria-label', 'aria-labelledby', 'title'].includes(a.name.getText(source)) &&
          a.initializer &&
          a.initializer.getText(source) !== '""') ||
        (a.name.getText(source) === 'type' && a.initializer?.getText(source) === '"hidden"')
    );
    const hiddenFile =
      attrs.some(
        (a) =>
          ts.isJsxAttribute(a) &&
          a.name.getText(source) === 'type' &&
          a.initializer?.getText(source) === '"file"'
      ) && /\bhidden\b/.test(node.attributes.getText(source));
    if (
      !named &&
      !hiddenFile &&
      !ts.findAncestor(
        node,
        (el) => ts.isJsxElement(el) && el.openingElement.tagName.getText(source) === 'label'
      )
    )
      throw new Error(
        `表单控件缺少名称或标签关联 ${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`
      );
  }
}
