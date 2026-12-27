import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { caddyfile } from './store-edge.mjs';

// 只使用本次生成的密钥、域名和临时卷。容器网络不连公网，也不发布主机端口。
const secret = () => randomBytes(32).toString('hex');
const project = `acct${secret().slice(0, 12)}`;
const dir = mkdtempSync(join(tmpdir(), project));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(GOMAXPROCS|GOMEMLIMIT|PATH|SystemRoot|TEMP|TMP|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|ProgramData|ProgramFiles|DOCKER_CONFIG)$/i.test(
      key
    )
  )
);
Object.assign(env, {
  STORE_PASSWORD: secret(),
  STORE_RUNTIME_PASSWORD: secret(),
  ACCT_ADMIN_PASSWORD: secret(),
  STORE_IMAGE: `${project}:test`,
  STORE_ORIGIN: 'https://main.test',
  STORE_CARD_KEYS_FILE: '/rings/private/card',
  STORE_MFA_KEYS_FILE: '/rings/private/mfa',
  STORE_MAIL_KEYS_FILE: '/rings/shared/mail',
  MAIL_GATEWAY_URL: 'https://mail.test/submit',
  MAIL_GATEWAY_TOKEN: secret(),
  MAIL_FROM: 'notify@example.org',
});
const compose = [
  'compose',
  '--env-file',
  join(dir, 'empty'),
  '-p',
  project,
  '-f',
  'compose.postgres.yaml',
  '-f',
  join(dir, 'test.yaml'),
];
const docker = (args, input) =>
  execFileSync('docker', args, {
    env,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 240000,
  }).trim();
const run = (...args) => docker([...compose, ...args]);
const db = (q) =>
  run('exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', 'accthub', '-Atc', q);
const rings = Object.fromEntries(
  ['card', 'mail', 'mfa'].map((scope) => [scope, { 1: secret(), 2: secret() }])
);
function mount(versions) {
  for (const [scope, ring] of Object.entries(rings)) {
    const path = join(dir, scope === 'mail' ? 'shared' : 'private', scope);
    writeFileSync(`${path}.tmp`, JSON.stringify(Object.fromEntries(versions.map((v) => [v, ring[v]]))), {
      mode: 0o644,
    });
    renameSync(`${path}.tmp`, path);
  }
}
function probe(replica, body) {
  docker(
    [
      ...compose,
      'exec',
      '-T',
      '--index',
      String(replica),
      '-e',
      'ACCT_ADMIN_PASSWORD',
      'api',
      'node',
      '--input-type=module',
    ],
    `
 import assert from 'node:assert/strict';
 const credentials={slug:'main',email:'admin@example.org',password:process.env.ACCT_ADMIN_PASSWORD};
 let token;
 async function call(path,data,origin='http://127.0.0.1:3100'){
   const r=await fetch(origin+'/api/'+path,{method:data?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(10000)});
   assert.equal(r.status,200,path+' '+r.status);
   return r.json();
 }
 token=(await call('auth/login',credentials)).token;
 ${body}`
  );
}
let built = false;
try {
  // 父目录仅当前用户可访问，分开挂载合成测试密钥以适配容器内非特权用户。
  mkdirSync(join(dir, 'private'));
  mkdirSync(join(dir, 'shared'));
  mount([1]);
  writeFileSync(join(dir, 'empty'), '');
  const config = caddyfile(env).replace('admin off', 'admin off\n  local_certs');
  writeFileSync(
    join(dir, 'Caddyfile'),
    `${config}
https://mail.test {
 @valid {
   method POST
   path /submit
   header Authorization "Bearer ${env.MAIL_GATEWAY_TOKEN}"
   header Idempotency-Key *
 }
 respond @valid \`{"id":"accepted"}\` 200
 respond 400
}
`
  );
  const bind = dir.replaceAll('\\', '/');
  writeFileSync(
    join(dir, 'test.yaml'),
    `services:
  api:
    ports: !reset []
    volumes: ["${bind}/private:/rings/private:ro","${bind}/shared:/rings/shared:ro"]
    environment:
      NODE_EXTRA_CA_CERTS: /rings/shared/ca.pem
  jobs:
    volumes: ["${bind}/shared:/rings/shared:ro"]
    environment:
      NODE_EXTRA_CA_CERTS: /rings/shared/ca.pem
  edge:
    image: caddy:2-alpine
    volumes: ["${bind}/Caddyfile:/etc/caddy/Caddyfile:ro"]
    networks:
      default:
        aliases: [main.test, mail.test]
networks:
  default:
    internal: true
`
  );
  docker(['build', '-f', 'Store.Dockerfile', '-t', env.STORE_IMAGE, '.']);
  built = true;
  run('up', '-d', 'edge', 'db');
  const edge = run('ps', '-q', 'edge');
  for (let i = 0; ; i++) {
    try {
      const pem = docker(['exec', edge, 'cat', '/data/caddy/pki/authorities/local/root.crt']);
      assert(pem.includes('BEGIN CERTIFICATE'));
      writeFileSync(join(dir, 'shared', 'ca.pem'), pem);
      break;
    } catch (err) {
      if (i >= 15) throw err;
      await wait(500);
    }
  }
  run('up', '-d', '--no-build', '--wait', '--scale', 'api=2', 'api');
  run(
    'exec',
    '-T',
    '-e',
    'ACCT_ADMIN_PASSWORD',
    'api',
    'node',
    'packages/identity/create-tenant.ts',
    'main',
    'admin@example.org'
  );
  probe(
    1,
    `
 assert.equal((await fetch('https://main.test/readyz')).status,200);
 assert.equal((await fetch('https://main.test/')).status,200);
 await call('auth/register',{...credentials,email:'member@example.org'},'https://main.test');
 await call('auth/mfa/start',{password:credentials.password});
 await call('offers',{title:'测试库存',price:'200',cost:'100',available:51,codes:Array.from({length:51},()=>crypto.randomUUID())});
 `
  );
  const counts = (v) =>
    db(
      `select (select count(*) from stock_cards where key_version=${v}),(select count(*) from account_factors where key_version=${v}),(select count(*) from mail_outbox where key_version=${v} and sealed is not null)`
    );
  assert.equal(counts(1), '51|1|1');
  mount([1, 2]);
  probe(
    1,
    `
 for(const scope of ['card','mail','mfa']){
 const s=await call('manage/'+scope+'-keys',{version:1,next:2});
 assert.equal(s.version,2);
 assert.equal(s.remaining,scope==='card'?'1':'0');
 }`
  );
  probe(2, `assert.equal((await call('manage/card-keys',{version:2,next:2})).remaining,'0');`);
  assert.equal(counts(2), '51|1|1');
  mount([2]);
  for (const index of [1, 2]) {
    run('exec', '-T', '--index', String(index), 'api', 'node', 'scripts/keys.ts', 'check');
    probe(
      index,
      `for(const s of ['card','mail','mfa'])assert.equal((await call('manage/'+s+'-keys')).version,2);`
    );
  }
  db(
    "insert into finance_alerts(tenant,checked_at,issues,samples) select tenant,now(),1,'{}'::jsonb from tenants"
  );
  run('up', '-d', '--no-deps', '--no-build', '--scale', 'jobs=2', 'jobs');
  for (let i = 0; ; i++) {
    const state = db(
      "select count(*) from mail_outbox where status='sent' and attempts=1 and sealed is null and key_version=2"
    );
    if (state === '2') break;
    if (i >= 50) throw new Error('注册邮件或运营告警未送达本地 HTTPS 网关');
    await wait(1000);
  }
  assert.equal(db('select count(*) from mail_outbox'), '2');
  console.log('双 API、双任务进程、本地 HTTPS、三类密钥热更新、跨实例续跑与旧密钥退役、注册及告警投递通过');
} finally {
  try {
    run('down', '--volumes', '--timeout', '5');
  } finally {
    try {
      if (built) docker(['image', 'rm', env.STORE_IMAGE]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
