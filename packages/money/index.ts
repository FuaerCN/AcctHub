/** 人民币以整数分表示。取 PostgreSQL bigint 的对称范围，保证每笔金额可等额冲正。 */
export const MAX_CENTS = 9223372036854775807n;

function checked(cents: bigint) {
  if (typeof cents !== 'bigint' || cents < -MAX_CENTS || cents > MAX_CENTS) {
    throw new RangeError('金额必须是可冲正的整数分');
  }
  return cents;
}

/** 接口仅接受十进制元字符串，精度超出时拒绝，不隐式舍入。 */
export function parseCny(value: string): bigint {
  const parts = typeof value === 'string' && /^(-?)(0|[1-9]\d{0,16})(?:\.(\d{1,2}))?$/.exec(value);
  if (!parts) throw new RangeError('人民币金额格式无效');
  const cents = BigInt(parts[2]) * 100n + BigInt((parts[3] ?? '').padEnd(2, '0'));
  return checked(parts[1] ? -cents : cents);
}

export function formatCny(cents: bigint): string {
  checked(cents);
  const magnitude = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}${magnitude / 100n}.${String(magnitude % 100n).padStart(2, '0')}`;
}

/** 10000 基点为原价。先将折后单价四舍五入到分，再乘数量。零元赠品走独立流程。 */
export function quote(unit: bigint, rateBps: number, quantity: number) {
  if (checked(unit) <= 0n) throw new RangeError('原价必须为正');
  if (!Number.isInteger(rateBps) || rateBps < 1 || rateBps > 10000) {
    throw new RangeError('折扣必须在 1 至 10000 基点之间');
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0) throw new RangeError('数量必须为正安全整数');
  const price = (unit * BigInt(rateBps) + 5000n) / 10000n;
  if (price === 0n) throw new RangeError('折后单价不足一分');
  return { unit: price, total: checked(price * BigInt(quantity)) };
}

/** 最大余数法。余数相同时按稳定受益人键升序分配，与查询返回顺序和运行环境语言无关。 */
export function allocate(total: bigint, recipients: readonly { key: string; weight: bigint }[]) {
  if (checked(total) < 0n) throw new RangeError('待分配金额不能为负');
  const keys = new Set<string>();
  let sum = 0n;
  for (const { key, weight } of recipients) {
    if (typeof key !== 'string' || !key.trim() || keys.has(key)) throw new RangeError('受益人键无效或重复');
    if (typeof weight !== 'bigint' || weight < 0n) throw new RangeError('权重必须是非负整数');
    keys.add(key);
    sum += weight;
  }
  if (sum === 0n) throw new RangeError('总权重必须为正');
  let remaining = total;
  const shares = recipients.map(({ key, weight }) => {
    const numerator = total * weight;
    const cents = numerator / sum;
    remaining -= cents;
    return { key, cents, remainder: numerator % sum };
  });
  shares.sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return shares.map(({ key, cents }, index) => ({
    key,
    cents: cents + (BigInt(index) < remaining ? 1n : 0n),
  }));
}
