import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const rules = {
  'packages/database': [],
  'packages/keys': [],
  'packages/money': [],
  'packages/contracts': ['packages/money'],
  'packages/ledger': [],
  'packages/jobs': [],
  'packages/identity': ['packages/keys', 'packages/mail', 'packages/referrals'],
  'packages/finance': ['packages/ledger', 'packages/money', 'packages/contracts'],
  'packages/store': [
    'packages/keys',
    'packages/finance',
    'packages/money',
    'packages/contracts',
    'packages/ledger',
    'packages/jobs',
  ],
  'apps/web': ['packages/fx', 'packages/contracts', 'packages/money'],
  'packages/support': ['packages/ledger'],
  'packages/reseller': ['packages/store'],
  'packages/payments': ['packages/ledger', 'packages/money'],
  'packages/group': ['packages/store'],
  'packages/upstream': ['packages/money', 'packages/store', 'packages/ledger'],
  'packages/sites': [],
  'packages/alipay': ['packages/ledger', 'packages/money'],
  'packages/bundles': ['packages/store', 'packages/money'],
  'packages/usdt': ['packages/ledger', 'packages/money'],
  'packages/oidc': ['packages/identity'],
  'packages/locales': [],
  'packages/returns': [
    'packages/money',
    'packages/alipay',
    'packages/epay',
    'packages/ledger',
    'packages/payments',
  ],
  'packages/branches': ['packages/identity'],
  'packages/audit': [],
  'packages/operations': ['packages/store'],
  'packages/fx': [],
  'packages/seats': ['packages/mail'],
  'packages/hooks': [],
  'packages/content': ['packages/mail'],
  'packages/mail': ['packages/keys'],
  'packages/referrals': ['packages/finance', 'packages/store'],
  'packages/epay': ['packages/ledger', 'packages/money'],
  'packages/pricing': ['packages/store'],
  'packages/tiers': ['packages/ledger', 'packages/finance'],
  'apps/api': [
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
  ledger_entries: ['packages/finance', 'packages/referrals', 'packages/returns'],
  ledger_balances: ['packages/ledger', 'packages/referrals', 'packages/reseller', 'packages/store'],
  withdrawals: ['packages/audit'],
  payout_requests: ['packages/audit'],
  period_checks: ['packages/audit'],
  statement_checks: ['packages/audit'],
  stripe_returns: ['packages/audit', 'packages/finance'],
  channel_returns: ['packages/audit', 'packages/finance'],
  usdt_returns: ['packages/audit', 'packages/finance'],
  card_rotations: ['packages/audit'],
  custody_releases: ['packages/keys', 'packages/store'],
  data_rotations: ['packages/audit'],
  stock_cards: ['packages/pricing', 'packages/sites'],
};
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
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    function check(ref) {
      if (ref.startsWith('.')) {
        const target = relative('.', resolve(dirname(path), ref))
          .replaceAll('\\', '/')
          .split('/')
          .slice(0, 2)
          .join('/');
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
    function visit(node) {
      if (ts.isPropertyAccessExpression(node) && ['sql.raw', 'sql.identifier'].includes(node.getText(source)))
        throw new Error(`业务 SQL 需要静态表名与参数绑定 ${path}`);
      if (ts.isTaggedTemplateExpression(node) && node.tag.getText(source) === 'sql') {
        const query = node.template.getText(source).replaceAll('"', '').toLowerCase();
        for (const [, table] of query.matchAll(
          /\b(?:from|join)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/g
        )) {
          if (
            Object.hasOwn(writers, table) &&
            !writers[table].includes(owner) &&
            !extraReaders[table]?.includes(owner)
          )
            throw new Error(`跨域读取违规 ${path} → ${table}`);
        }
        for (const [, table] of query.matchAll(
          /\b(?:insert\s+into|update|delete\s+from|merge\s+into|truncate(?:\s+table)?)\s+(?:only\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/g
        )) {
          if (Object.hasOwn(writers, table) && !writers[table].includes(owner))
            throw new Error(`跨域写入违规 ${path} → ${table}`);
        }
      }
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        check(node.moduleSpecifier.text);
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
