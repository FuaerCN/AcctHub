import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
export function publisherForLab() {
  const { LAB_TOKEN, LAB_CONTROL, DATABASE_URL, NODE_EXTRA_CA_CERTS } = process.env;
  const scopes = ['card', 'mfa', 'mail'];
  const root = '/tmp/custody',
    addr = 'https://vault.lab.test';
  mkdirSync(root, { mode: 0o700 });
  const token = '/tmp/token';
  writeFileSync(token, LAB_TOKEN, { mode: 0o600 });
  const publisher = {
    DATABASE_URL,
    NODE_EXTRA_CA_CERTS,
    VAULT_ADDR: addr,
    VAULT_NAMESPACE: 'commerce',
    VAULT_TOKEN_FILE: token,
    VAULT_KV_PATH: 'accthub/prod',
    CUSTODY_DIR: root,
  };
  const files = Object.fromEntries(
    scopes.map((k) => [`STORE_${k.toUpperCase()}_KEYS_FILE`, `${root}/current/${k}.json`])
  );
  async function sync(mode, ok = true, action = 'sync', dir = root) {
    const res = await fetch(`${addr}/lab`, {
      method: 'POST',
      headers: { authorization: `Bearer ${LAB_CONTROL}` },
      body: mode,
      redirect: 'error',
    });
    assert.equal(res.status, 200);
    const current = () => (readdirSync(dir).includes('current') ? readlinkSync(`${dir}/current`) : null);
    const old = current();
    const result = spawnSync(process.execPath, ['scripts/key-custody.mjs', action], {
      env: { ...publisher, CUSTODY_DIR: dir },
      timeout: 20000,
      encoding: 'utf8',
    });
    assert.equal(result.status, ok ? 0 : 1, `${mode} ${action} 结果异常 ${result.stderr.slice(0, 80)}`);
    assert(!(result.stdout + result.stderr).includes(LAB_TOKEN));
    if (!ok) assert.equal(current(), old);
    assert.equal(readdirSync(dir).length, current() ? 2 : 0);
  }
  return { sync, files, token, scopes };
}
