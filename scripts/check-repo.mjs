import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
const files = new Set(git('ls-files', '-z'));
const errors = git('ls-files', '-ci', '--exclude-per-directory=.gitignore', '-z').map(
  (path) => `已跟踪忽略文件 ${path}`
);
for (const path of [
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.node-version',
  '.github/workflows/ci.yml',
  '.gitignore',
  '.gitattributes',
]) {
  if (!files.has(path)) errors.push(`缺少必要的跟踪文件 ${path}`);
}
for (const file of files) {
  if (/^(scripts\/worker\/|scripts\/(store-demo|demo-)|wrangler\.)/.test(file))
    errors.push(`自部署仓库包含体验站文件 ${file}`);
  if (
    /^apps\/.*\.[jt]sx?$/.test(file) &&
    /__ACCTHUB_SANDBOX__|AuthDemoShortcuts|DemoCashierModal|demo_instant|mock_sandbox|accthub\.demo\.seed/.test(
      readFileSync(file, 'utf8')
    )
  )
    errors.push(`应用入口引用体验站代码 ${file}`);
}
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
if (
  readFileSync('.node-version', 'utf8').trim() !== pkg.engines.node ||
  pkg.packageManager !== `pnpm@${pkg.engines.pnpm}`
)
  errors.push('工具链版本声明不一致');
for (const file of ['.githooks/pre-commit', '.githooks/commit-msg']) {
  if (!git('ls-files', '-s', '-z', file)[0]?.startsWith('100755 ')) errors.push(`钩子缺少执行权限 ${file}`);
}
const docs = [...files].filter((path) => path.endsWith('.md'));
const directories = new Set(['.']);
for (const path of files) {
  for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) directories.add(dir);
}
for (const file of docs) {
  const body = readFileSync(file, 'utf8');
  for (const [, url] of body.matchAll(/\]\(([^\s)]+)\)/g)) {
    if (/^(?:https?:|mailto:|#)/.test(url)) continue;
    const local = decodeURIComponent(url.split(/[?#]/)[0]);
    const target = posix.join(posix.dirname(file), local).replace(/\/$/, '');
    if (!files.has(target) && !directories.has(target)) errors.push(`${file} 链接未指向已跟踪路径 ${url}`);
  }
  for (const [, name] of body.matchAll(/\bpnpm run ([\w:-]+)/g)) {
    if (!name.endsWith(':') && !Object.hasOwn(pkg.scripts, name)) errors.push(`${file} 脚本不存在 ${name}`);
  }
}
if (errors.length) throw new Error(errors.join('\n'));
console.info('仓库跟踪范围、钩子、工具链与文档检查通过，文档数', docs.length);
