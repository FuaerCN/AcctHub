import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
if (git('status', '--porcelain') || !process.env.npm_execpath)
  throw new Error('请在干净的工作区使用 pnpm 打包');
const sha = git('rev-parse', 'HEAD');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const version = `v${pkg.version}`;
const name = `AcctHub-${version}-selfhost`;
const output = resolve('release', sha);
const temp = mkdtempSync(join(tmpdir(), 'accthub-install-'));
const root = join(temp, name);
const copy = (source, file = source) => {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  copyFileSync(source, path);
};
try {
  for (const path of git('ls-files', 'apps/api', 'apps/jobs', 'packages').split('\n')) {
    if (/\.(ts|sql)$/.test(path) && !path.endsWith('.test.ts')) copy(path);
  }
  for (const path of [
    'compose.postgres.yaml',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'LICENSE',
    'scripts/pg-migrate.mjs',
    'scripts/reconcile.ts',
    'scripts/keys.ts',
    'scripts/key-custody.mjs',
  ])
    copy(path);
  for (const path of ['init.mjs', 'Store.Dockerfile', 'Store.Dockerfile.dockerignore'])
    copy(`scripts/selfhost/${path}`, path);
  copy('apps/web/dist/index.html');
  copy('apps/web/dist/favicon.svg');
  copy('apps/web/dist/theme-preload.js');
  for (const file of readdirSync('apps/web/dist/assets')) {
    if (!/^[\w.-]+\.(css|js|woff2|svg|png)$/.test(file)) throw new Error('出现未核准的前端产物');
    copy(`apps/web/dist/assets/${file}`);
  }
  const guide = readFileSync('scripts/selfhost/README.template', 'utf8')
    .replaceAll('__COMMIT__', sha)
    .replaceAll('__SHORT__', sha.slice(0, 7))
    .replaceAll('__VERSION__', version);
  writeFileSync(join(root, 'README.md'), guide);
  // 前端已编译，服务端只安装运行依赖。沿用锁文件，离线裁剪开发工具。
  delete pkg.devDependencies;
  for (const key of ['react', 'react-dom', 'react-router-dom', 'lucide-react', '@tanstack/react-query'])
    delete pkg.dependencies[key];
  pkg.scripts = {
    start: 'node apps/api/main.ts',
    jobs: 'node apps/jobs/main.ts',
    keys: 'node scripts/keys.ts',
  };
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2));
  execFileSync(
    process.execPath,
    [process.env.npm_execpath, 'install', '--lockfile-only', '--offline', '--ignore-scripts'],
    { cwd: root, stdio: 'inherit' }
  );
  for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (file.isDirectory()) continue;
    if (
      !file.isFile() ||
      /^(\.env|demo|mock)|\.test\.|\.(key|pem|log|map)$/.test(file.name) ||
      /admin@accthub\.dev|member@accthub\.dev|demo@accthub\.dev|mock_sandbox|demo_instant|alipay_demo|wechat_demo|模拟支付|demo-member|demo-reset|demo-cashier|demo-voucher|demo\/(login|cashier)|accthub\.demo\.seed|模拟账号登录|wrangler|playwright|vitest/.test(
        readFileSync(join(file.parentPath, file.name), 'utf8')
      )
    )
      throw new Error(`交付包发现非正式文件或标记 ${file.name}`);
  }
  const zip = `${name}.zip`;
  if (process.platform === 'win32') execFileSync('tar', ['-a', '-cf', zip, name], { cwd: temp });
  else execFileSync('zip', ['-qr', zip, name], { cwd: temp });
  const hash = createHash('sha256')
    .update(readFileSync(join(temp, zip)))
    .digest('hex');
  mkdirSync(output, { recursive: true });
  copyFileSync(join(temp, zip), join(output, zip));
  writeFileSync(join(output, 'SHA256SUMS'), `${hash}  ${zip}\n`);
  console.log(output, hash);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
