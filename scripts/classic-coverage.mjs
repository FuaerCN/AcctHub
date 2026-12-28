import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const base = 'v0.1.0-beta.2';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
const previous = git('ls-tree', '-r', '--name-only', base, 'src', 'shared', 'public', 'index.html')
  .trim()
  .split('\n')
  .filter(
    (p) =>
      !p.includes('.test.') &&
      ![
        'shared/build-flags.d.ts',
        'src/components/AuthDemoShortcuts.tsx',
        'src/components/DemoCashierModal.tsx',
      ].includes(p)
  );
const current = (path) => readFileSync(join('apps/web/classic', path), 'utf8');
for (const p of previous) assert.ok(current(p).length, p);
for (const [p, re] of [
  ['src/App.tsx', /path="([^"]+)"/g],
  ['src/features/admin/admin-nav.ts', /id: '([^']+)'/g],
  ['src/features/agent/agent-nav.ts', /id: '([^']+)'/g],
]) {
  const list = (text) => Array.from(text.matchAll(re), (m) => m[1]);
  const keys = list(git('show', `${base}:${p}`));
  assert.deepEqual(list(current(p)), keys, p);
  console.log(p, keys.length);
}
console.log('原版文件路径', previous.length);
const sources = (dir) =>
  readdirSync(dir, { recursive: true })
    .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts'))
    .map((p) => join(dir, p));
const routes = [];
const requests = [];
// 仅裁剪构建常量明确控制的分支。运行时条件仍逐个核查。
function inspect(path) {
  const tree = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  function visit(n) {
    if (ts.isCallExpression(n)) {
      const call = n.expression.getText(tree),
        arg = n.arguments[0];
      if (arg) {
        const pathOf = (value) => {
          if (ts.isStringLiteralLike(value)) return value.text;
          if (ts.isConditionalExpression(value)) return pathOf(value.whenFalse);
          if (!ts.isTemplateExpression(value)) return '';
          let route = value.head.text;
          for (const { expression, literal } of value.templateSpans) {
            if (
              route.includes('?') ||
              (ts.isConditionalExpression(expression) && pathOf(expression.whenTrue).startsWith('?'))
            )
              break;
            route += `:param${literal.text}`;
          }
          return route;
        };
        const raw = pathOf(arg).split('?')[0];
        if (/^app\.(get|post|put|patch|delete)$/.test(call)) routes.push([call.slice(4).toUpperCase(), raw]);
        if (['apiRequest', 'apiDownloadBlob'].includes(call) && raw.startsWith('/api/')) {
          const method = n.arguments[1]?.getText(tree).match(/method:\s*['"]([A-Z]+)/)?.[1] ?? 'GET';
          requests.push([path, method, raw]);
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(tree);
}
for (const p of [...sources('apps/api'), ...sources('apps/web/classic/src/api')]) inspect(p);
const match = (method, path) =>
  routes.some(
    ([m, p]) =>
      !p.includes(':param') &&
      m === method &&
      p.split('/').length === path.split('/').length &&
      p.split('/').every((s, i) => s.startsWith(':') || s === path.split('/')[i])
  );
const missing = requests.filter(([, m, p]) => !match(m, p));
console.log('旧请求调用点', requests.length, '未找到同方法同路径的静态路由', missing.length);
for (const [file, items] of Object.entries(Object.groupBy(missing, ([file]) => file)))
  console.log(file, items.length);
if (process.argv.includes('--list')) for (const row of missing) console.log(row.join(' '));
