import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Git 提交信息规范校验脚本
 *
 * 强制约束：
 * 1. 首行符合 Conventional Commits：type(scope)? 可以带 ! 标记破坏性变更
 * 2. 禁止 UTF-8 BOM 字符与无意义短语
 * 3. 描述内容必须包含简体中文字符，且标题长度不超过 80 个字符
 */

const ALLOWED_TYPES = [
  'feat',
  'fix',
  'docs',
  'style',
  'refactor',
  'perf',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
];

const HEADER_PATTERN = new RegExp(
  `^(${ALLOWED_TYPES.join('|')})(?:\\(([a-z0-9][a-z0-9._/-]*)\\))?!?: (\\S.*)$`
);

/** 校验单条提交信息是否满足项目中文工程规范 */
export function validateCommitMessage(rawMessage) {
  const errors = [];
  if (!rawMessage?.trim()) {
    return { valid: false, errors: ['提交信息不能为空。'] };
  }

  if (rawMessage.startsWith('\uFEFF')) {
    errors.push('提交信息开头包含 UTF-8 BOM 字符，请移除后重试。');
  }

  const lines = rawMessage
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => !line.startsWith('#'));

  const header = lines[0] || '';
  if (!header.trim()) {
    return { valid: false, errors: ['提交信息首行不能为空。'] };
  }

  // 自动放行 Git 原生合并和回滚提交
  if (/^(Merge |Revert ")/.test(header)) {
    return { valid: errors.length === 0, errors };
  }

  if (lines[1]?.trim()) errors.push('标题与正文之间须留空行。');
  if (header.trim() !== header) errors.push('标题首尾不能有空白。');
  const match = header.match(HEADER_PATTERN);
  if (!match) {
    errors.push(
      `首行格式不符合规范，须为 "<type>(<scope>): <中文描述>"，允许的类型：${ALLOWED_TYPES.join(', ')}`
    );
  } else {
    const description = match[3].trim();
    if (!/[\u4e00-\u9fff]/.test(description)) {
      errors.push('提交描述必须使用简体中文编写（可保留必要的英文专有名词或路径）。');
    }
    if (description.length < 4) {
      errors.push('提交描述过于简短，请清晰说明本次改动意图（不少于 4 个字符）。');
    }
  }

  if (header.length > 80) {
    errors.push(`首行长度为 ${header.length}，建议精简至 80 个字符以内。`);
  }

  return { valid: errors.length === 0, errors };
}

function check(raw, ref) {
  const { errors } = validateCommitMessage(raw);
  if (errors.length) {
    console.error(ref, errors.join(' '), '示例：fix(ledger): 修正退款凭证的入账顺序');
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  const [, , target, base, head] = process.argv;
  if (target === '--range') {
    if (![base, head].every((value) => /^[0-9a-f]{40}$/.test(value)))
      throw new Error('提交范围需要完整 Git 哈希');
    const commits = execFileSync(
      'git',
      ['log', '--no-merges', '--format=%H%x00%B', '-z', `${base}..${head}`],
      { encoding: 'utf8' }
    ).split('\0');
    for (let i = 0; i + 1 < commits.length; i += 2) check(commits[i + 1], commits[i].slice(0, 10));
  } else if (target) check(readFileSync(target, 'utf8'), '提交信息');
  else throw new Error('请提供提交消息文件或 --range 起点 终点');
}
