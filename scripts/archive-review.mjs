import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquire } from './archive-lock.mjs';

function check(ok, message) {
  if (!ok) throw new Error(message);
}
function setting(name, fallback, min, max) {
  const raw = process.env[name] ?? String(fallback);
  const value = Number(raw);
  check(/^(0|[1-9]\d*)$/.test(raw) && value >= min && value <= max, `参数 ${name} 超出范围`);
  return value;
}

// 台账按备份完成顺序追加。优先最新一份，剩余额度随机抽查更早的不同对象。
export function select(register, now, days, limit) {
  const cutoff = now + days * 86400000;
  const seen = new Set();
  const eligible = [];
  for (const line of register.split(/\r?\n/)) {
    if (!line.trim()) continue;
    check(line.length <= 2048, '台账单行过长');
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      throw new Error('台账必须每行一条完整 JSON');
    }
    const { id, sha256, retainUntil } = entry ?? {};
    check(
      typeof id === 'string' &&
        /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) &&
        typeof sha256 === 'string' &&
        /^[a-f0-9]{64}$/.test(sha256) &&
        typeof retainUntil === 'string' &&
        Number.isFinite(Date.parse(retainUntil)) &&
        new Date(retainUntil).toISOString() === retainUntil,
      '台账编号、摘要或保留截止时间无效'
    );
    check(!seen.has(id), '台账含重复编号');
    seen.add(id);
    if (Date.parse(retainUntil) > cutoff) eligible.push({ id, sha256, retainUntil });
  }
  check(eligible.length, '无满足剩余保留天数的归档');
  const count = eligible.length;
  const selected = [eligible.pop()];
  while (selected.length < limit && eligible.length) {
    const index = randomInt(eligible.length);
    selected.push(eligible[index]);
    eligible[index] = eligible.at(-1);
    eligible.pop();
  }
  return { selected, count };
}

function review() {
  check(process.argv.length === 2, '复核任务只接受环境配置');
  acquire('archive-review', 'verify');
  const { BACKUP_ENDPOINT, BACKUP_REVIEW_TOKEN_FILE, BACKUP_REVIEW_REGISTER } = process.env;
  check(
    BACKUP_ENDPOINT && isAbsolute(BACKUP_REVIEW_TOKEN_FILE ?? '') && isAbsolute(BACKUP_REVIEW_REGISTER ?? ''),
    '请配置归档端点、复核令牌文件和台账绝对路径'
  );
  const info = statSync(BACKUP_REVIEW_REGISTER);
  check(info.isFile() && info.size <= 4 * 1024 ** 2, '台账须为不超过 4 MiB 的普通文件');
  const days = setting('BACKUP_REVIEW_MIN_DAYS', 0, 0, 36500);
  const limit = setting('BACKUP_REVIEW_LIMIT', 2, 1, 20);
  const { selected, count } = select(readFileSync(BACKUP_REVIEW_REGISTER, 'utf8'), Date.now(), days, limit);
  const script = fileURLToPath(new URL('./backup.mjs', import.meta.url));
  const env = {
    BACKUP_ENDPOINT,
    BACKUP_TOKEN_FILE: BACKUP_REVIEW_TOKEN_FILE,
    NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
    SystemRoot: process.env.SystemRoot,
  };
  let failed = 0;
  for (const { id, sha256, retainUntil } of selected) {
    const result = spawnSync(
      process.execPath,
      ['--max-old-space-size=96', script, 'verify', id, sha256, retainUntil],
      {
        env,
        encoding: 'utf8',
        timeout: 3610000,
        maxBuffer: 8192,
      }
    );
    const verified = result.status === 0 && JSON.parse(result.stdout).verified === true;
    if (!verified) failed++;
    console.log(JSON.stringify({ id, verified, retainUntil }));
  }
  console.log(JSON.stringify({ eligible: count, checked: selected.length, failed }));
  if (failed) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    review();
  } catch (error) {
    console.error(
      '归档复核未完成',
      /^[\u4e00-\u9fff]/.test(error.message) ? error.message : '请检查台账、权限和配置'
    );
    process.exitCode = 1;
  }
}
