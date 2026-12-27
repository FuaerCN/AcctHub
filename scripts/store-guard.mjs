import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';

const rules = {
  'packages/money': [],
  'packages/contracts': ['packages/money'],
  'packages/ledger': [],
  'packages/jobs': [],
  'packages/store': ['packages/money', 'packages/contracts', 'packages/ledger', 'packages/jobs'],
  'apps/web': ['packages/contracts', 'packages/money'],
  'apps/api': ['packages/store', 'packages/contracts'],
  'apps/jobs': ['packages/jobs'],
};
for (const root of ['packages', 'apps']) {
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.tsx?$/.test(file) || /\.test\.ts$/.test(file)) continue;
    const path = resolve(root, file);
    const owner = `${root}/${file.split(/[\\/]/)[0]}`;
    if (!Object.hasOwn(rules, owner)) throw new Error(`未声明业务边界 ${owner}`);
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
    for (const node of source.statements) {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier) continue;
      const ref = node.moduleSpecifier.text;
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
