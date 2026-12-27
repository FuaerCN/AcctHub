import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateCommitMessage } from './check-commit-msg.mjs';
import { Latency } from './latency.ts';

test('提交标题和正文遵守仓库约定', () => {
  for (const msg of [
    'feat: 新增会员折扣',
    'fix(api)!: 移除旧版接口\n\n改用订单查询。',
    'docs: 更新部署说明\r\n# 注释',
  ])
    assert.equal(validateCommitMessage(msg).valid, true, msg);
  for (const msg of [
    'fix:  修改错误提示',
    'fix: typo',
    'fixup! feat: 新增会员折扣',
    'feat: 新增会员折扣\n正文',
    'fix: 简短',
    '\ufeffMerge branch',
    `docs: ${'文'.repeat(75)}`,
  ])
    assert.equal(validateCommitMessage(msg).valid, false, msg);
});
test('按毫秒统计的分位数与完整排序一致，重置不影响总样本', () => {
  const all = new Latency(),
    minute = new Latency();
  const input = Array.from({ length: 10001 }, (_, i) => (i % 103 === 0 ? 62001.7 : (i % 143) / 3));
  for (const value of input) {
    all.add(value);
    minute.add(value);
  }
  input.sort((a, b) => a - b);
  for (const p of [0, 0.5, 0.95, 0.99, 1])
    assert.equal(all.percentile(p), Math.round(input[Math.floor((input.length - 1) * p)]));
  minute.reset();
  assert.equal(minute.percentile(0.95), 0);
  assert.equal(all.count, input.length);
});
